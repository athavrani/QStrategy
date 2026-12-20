import React, { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Text, TouchableOpacity, View } from 'react-native';
import { WebView } from 'react-native-webview';
import CookieManager from '@react-native-cookies/cookies';
import { createThemedStyles, useTheme } from '../../theme';
import { kiteAuth } from '../../services/kite/KiteAuthService';
import {
  KITE_WEB_LOGIN_URL,
  captureWebSession,
  isAllowedNavigation,
  isSignedInUrl,
} from '../../services/kite/KiteWebLogin';

export const WEB_LOGIN_NOTICE =
  'Unofficial: this signs in to the Kite website and uses its web-session token, which Zerodha does not offer as an API. ' +
  'The app injects nothing into the page and cannot see what you type; it only reads the session after you are in, ' +
  'then wipes the browser session.';

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Called after a session was captured, validated and saved. */
  onConnected: () => void;
}

/** Full-screen Zerodha login. The user types the password and two-factor code on Zerodha's own page. */
export function KiteWebLoginModal({ visible, onClose, onConnected }: Props) {
  const { colors } = useTheme();
  const styles = useThemedStyles();
  const [status, setStatus] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const capturing = useRef(false);
  const finished = useRef(false);

  const wipe = useCallback(async () => {
    try {
      await CookieManager.clearAll(false);
    } catch {
      // nothing to clear
    }
  }, []);

  const close = useCallback(async () => {
    await wipe();
    finished.current = false;
    capturing.current = false;
    setStatus(null);
    setLoading(true);
    onClose();
  }, [onClose, wipe]);

  const tryCapture = useCallback(async () => {
    if (capturing.current || finished.current) return;
    capturing.current = true;
    setStatus('Signed in. Saving the session...');
    try {
      const result = await captureWebSession({
        getCookies: (url) => CookieManager.get(url, false) as Promise<Record<string, { value: string }>>,
        clearCookies: async () => {
          await CookieManager.clearAll(false);
        },
        connect: (token, userId) => kiteAuth.connectWithEnctoken(token, userId),
      });
      if (result.ok) {
        finished.current = true;
        onConnected();
        await close();
      } else {
        // Not signed in yet keeps waiting; any other failure is shown so the user can retry or cancel
        setStatus(result.notSignedIn ? null : result.message);
      }
    } finally {
      capturing.current = false;
    }
  }, [close, onConnected]);

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={close} testID="kite-weblogin-modal">
      <View style={styles.screen}>
        <View style={styles.header}>
          <Text style={styles.title}>Log in to Zerodha</Text>
          <TouchableOpacity onPress={close} testID="kite-weblogin-cancel">
            <Text style={[styles.cancel, { color: colors.bearish }]}>Cancel</Text>
          </TouchableOpacity>
        </View>
        <Text style={styles.notice} testID="kite-weblogin-notice">
          {WEB_LOGIN_NOTICE}
        </Text>
        {status ? (
          <Text style={styles.status} testID="kite-weblogin-status">
            {status}
          </Text>
        ) : null}
        {loading ? <ActivityIndicator style={styles.spinner} color={colors.textPrimary} /> : null}
        {visible ? (
          <WebView
            testID="kite-weblogin-webview"
            source={{ uri: KITE_WEB_LOGIN_URL }}
            style={styles.web}
            incognito
            sharedCookiesEnabled={false}
            thirdPartyCookiesEnabled={false}
            javaScriptEnabled
            domStorageEnabled
            setSupportMultipleWindows={false}
            allowFileAccess={false}
            mixedContentMode="never"
            originWhitelist={['https://kite.zerodha.com']}
            onShouldStartLoadWithRequest={(request: { url: string }) => isAllowedNavigation(request.url)}
            onLoadEnd={() => setLoading(false)}
            onNavigationStateChange={(nav: { url: string }) => {
              if (isSignedInUrl(nav.url)) void tryCapture();
            }}
          />
        ) : null}
      </View>
    </Modal>
  );
}

const useThemedStyles = createThemedStyles((colors) => ({
  screen: { flex: 1, backgroundColor: colors.obsidian, paddingTop: 36 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 8 },
  title: { color: colors.textPrimary, fontSize: 18, fontWeight: '700' },
  cancel: { fontSize: 15, fontWeight: '700' },
  notice: { color: colors.textMuted, fontSize: 12, paddingHorizontal: 16, paddingBottom: 8 },
  status: { color: colors.warning, fontSize: 13, paddingHorizontal: 16, paddingBottom: 8 },
  spinner: { position: 'absolute', top: 160, alignSelf: 'center', zIndex: 2 },
  web: { flex: 1, backgroundColor: colors.obsidian },
}));
