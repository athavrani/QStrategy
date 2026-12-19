import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
import { createThemedStyles } from '../../theme';
import { useRadarStore } from '../../store/useRadarStore';
import { useKiteConnection } from '../../hooks/useKiteConnection';
import { kiteFeedSocket } from '../../services/kite/KiteFeedSocket';
import type { KiteAuthState } from '../../services/kite/KiteAuthService';
import type { StreamerTelemetry } from '../../services/kite/KiteCredentialVault';
import type { MarketSessionStatus } from '../../types/mobile';

export interface FeedHealth {
  level: 'warning' | 'error';
  message: string;
  /** RETRY restarts the feed; SETTINGS opens Settings; TOKEN opens Settings to paste a fresh token. */
  action: 'RETRY' | 'SETTINGS' | 'TOKEN';
}

export const CONNECTING_GRACE_MS = 6000;

const ACTIVE_SESSIONS: MarketSessionStatus[] = ['PRE_MARKET', 'STABILIZING', 'REGULAR_HOURS'];

export const TOKEN_EXPIRED_MESSAGE = 'Token expired: paste a fresh one';

/**
 * Returns the banner to show, or null when the feed is healthy or its absence is expected (market closed).
 * Token problems are shown at any hour, because a token can only be fixed by the user.
 */
export function getFeedHealth(
  auth: Pick<KiteAuthState, 'status' | 'message'>,
  feed: Pick<StreamerTelemetry, 'status' | 'lastError'>,
  marketStatus: MarketSessionStatus,
  connectingLongerThanGrace: boolean
): FeedHealth | null {
  if (auth.status === 'UNCONFIGURED') {
    return { level: 'warning', message: 'No Zerodha token is saved. Paste one in Settings to start the live feed.', action: 'SETTINGS' };
  }
  if (auth.status === 'EXPIRED' || feed.status === 'TOKEN_EXPIRED') {
    return { level: 'error', message: TOKEN_EXPIRED_MESSAGE, action: 'TOKEN' };
  }
  if (auth.status === 'INVALID') {
    return { level: 'error', message: auth.message ?? 'Zerodha does not accept this token. Check it in Settings.', action: 'SETTINGS' };
  }
  if (!ACTIVE_SESSIONS.includes(marketStatus)) return null;

  if (auth.status === 'UNREACHABLE') {
    return { level: 'warning', message: auth.message ?? 'Cannot reach Zerodha.', action: 'RETRY' };
  }
  if (feed.status === 'ERROR' || feed.status === 'DISCONNECTED') {
    return { level: 'error', message: `Live feed disconnected${feed.lastError ? `: ${feed.lastError}` : ''}`, action: 'RETRY' };
  }
  if (feed.status === 'CONNECTING' && connectingLongerThanGrace) {
    return { level: 'warning', message: 'Still connecting to the Zerodha live feed...', action: 'RETRY' };
  }
  return null;
}

const ACTION_LABEL: Record<FeedHealth['action'], string> = { RETRY: 'Retry', SETTINGS: 'Settings', TOKEN: 'Paste token' };

interface Props {
  onOpenSettings?: () => void;
}

export function FeedHealthBanner({ onOpenSettings }: Props): React.JSX.Element | null {
  const styles = useThemedStyles();
  const { auth, feed } = useKiteConnection();
  const marketStatus = useRadarStore((s) => s.marketStatus);

  const [graceElapsed, setGraceElapsed] = useState(false);
  useEffect(() => {
    if (feed.status !== 'CONNECTING') {
      setGraceElapsed(false);
      return;
    }
    const timer = setTimeout(() => setGraceElapsed(true), CONNECTING_GRACE_MS);
    return () => clearTimeout(timer);
  }, [feed.status]);

  const health = getFeedHealth(auth, feed, marketStatus, graceElapsed);
  if (!health) return null;

  const showAction = health.action === 'RETRY' || Boolean(onOpenSettings);
  return (
    <View style={[styles.banner, health.level === 'error' ? styles.error : styles.warning]} accessibilityRole="alert">
      <Text style={styles.message} numberOfLines={2}>
        {health.message}
      </Text>
      {showAction && (
        <TouchableOpacity
          style={styles.action}
          onPress={() => (health.action === 'RETRY' ? void kiteFeedSocket.retry() : onOpenSettings?.())}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        >
          <Text style={styles.actionText}>{ACTION_LABEL[health.action]}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const useThemedStyles = createThemedStyles((colors) => ({
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 12,
    borderBottomWidth: 1,
  },
  error: { backgroundColor: colors.bearishSubtle, borderBottomColor: colors.bearish },
  warning: { backgroundColor: colors.warningSubtle, borderBottomColor: colors.warning },
  message: { flex: 1, color: colors.textPrimary, fontSize: 12, fontWeight: '600' },
  action: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: colors.surfaceHover,
  },
  actionText: { color: colors.textPrimary, fontSize: 12, fontWeight: '700' },
}));
