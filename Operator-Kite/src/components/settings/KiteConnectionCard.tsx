import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator } from 'react-native';
import { createThemedStyles, useTheme } from '../../theme';
import { kiteAuth, type KiteAuthState } from '../../services/kite/KiteAuthService';
import { kiteVault, type KiteSession } from '../../services/kite/KiteCredentialVault';
import { kiteFeedSocket, testKiteFeedConnection } from '../../services/kite/KiteFeedSocket';
import { callbackUrlFor, kiteOfficialLogin, type LoginState } from '../../services/kite/KiteOfficialLogin';
import { KiteWebLoginModal } from './KiteWebLoginModal';
import type { KiteAuthMode } from '../../services/kite/kiteConstants';
import { useKiteConnection } from '../../hooks/useKiteConnection';
import { confirmCredentialChange } from './biometricGate';

export const ENCTOKEN_WARNING =
  "This mode uses Zerodha's undocumented web-session token (enctoken), the one the Kite website itself uses. " +
  'It is not an officially supported API, it may stop working at any time, and using it may conflict with Zerodha\'s terms. ' +
  'The token expires about 06:00 IST every day, so you must paste a fresh one each morning.';

export const ACCESS_TOKEN_NOTE =
  'Official Kite Connect: enter the api_key and the access_token of your own Kite Connect app. ' +
  'Never enter your api_secret here, the app does not need it. The access_token also expires about 06:00 IST.';

export const OFFICIAL_SIGNIN_NOTE =
  'Recommended. You log in on Zerodha\'s own page in your browser, so this app never sees your password or code. ' +
  'It needs a small token service that you run (backend/kite-token-worker); that service keeps the api_secret.';

const STATUS_LABEL: Record<KiteAuthState['status'], string> = {
  UNCONFIGURED: 'NOT CONNECTED',
  VALIDATING: 'CHECKING...',
  VALID: 'CONNECTED',
  INVALID: 'TOKEN REJECTED',
  EXPIRED: 'TOKEN EXPIRED',
  UNREACHABLE: 'CANNOT REACH ZERODHA',
};

const FEED_LABEL: Record<string, string> = {
  STREAMING: 'Streaming',
  CONNECTING: 'Connecting',
  DISCONNECTED: 'Not connected',
  TOKEN_EXPIRED: 'Token expired',
  ERROR: 'Error',
};

/** IST wall-clock text for the moment a token was saved. */
function savedAtText(savedAt: number | undefined): string {
  if (!savedAt) return 'unknown time';
  return `${new Date(savedAt + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ')} IST`;
}

/**
 * The Zerodha connection: auth mode, manual token entry, live status, test/retry/remove and an optional token
 * service. A stored token is never shown; only its mode, user id and save time are.
 */
export function KiteConnectionCard() {
  const { colors } = useTheme();
  const styles = useThemedStyles();
  const { auth, feed } = useKiteConnection();

  const [mode, setMode] = useState<KiteAuthMode>('ENCTOKEN');
  const [session, setSession] = useState<Pick<KiteSession, 'mode' | 'userId' | 'savedAt'> | null>(null);
  const [token, setToken] = useState('');
  const [userId, setUserId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [showSecrets, setShowSecrets] = useState(false);
  const [busy, setBusy] = useState<null | 'save' | 'test' | 'fetch'>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);

  const [provider, setProvider] = useState<{ url: string; hasSecret: boolean } | null>(null);
  const [providerUrl, setProviderUrl] = useState('');
  const [providerSecret, setProviderSecret] = useState('');
  const [providerMessage, setProviderMessage] = useState<string | null>(null);

  const [loginApiKey, setLoginApiKey] = useState('');
  const [loginBackend, setLoginBackend] = useState('');
  const [login, setLogin] = useState<LoginState>(kiteOfficialLogin.getState());
  const [webLoginOpen, setWebLoginOpen] = useState(false);

  const openWebLogin = async () => {
    setMessage(null);
    if (!(await confirmCredentialChange('Authenticate to log in to Zerodha'))) {
      setMessage('Biometric verification is required to log in.');
      return;
    }
    setWebLoginOpen(true);
  };

  useEffect(() => kiteOfficialLogin.subscribe(setLogin), []);
  useEffect(() => {
    let active = true;
    kiteVault
      .getLoginConfig()
      .then((c) => {
        if (!active || !c) return;
        setLoginApiKey(c.apiKey);
        setLoginBackend(c.backendUrl);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const signIn = async () => {
    const saved = await kiteOfficialLogin.saveConfig({ apiKey: loginApiKey, backendUrl: loginBackend });
    if (!saved.ok) {
      setLogin({ phase: 'ERROR', message: saved.message });
      return;
    }
    if (!(await confirmCredentialChange('Authenticate to sign in with Zerodha'))) {
      setLogin({ phase: 'ERROR', message: 'Biometric verification is required to sign in.' });
      return;
    }
    await kiteOfficialLogin.start();
  };

  const loadSaved = useCallback(async () => {
    const [s, p] = await Promise.all([kiteVault.getSession(), kiteVault.getProvider()]);
    // Only the masked facts about the saved token are kept in component state, never the token itself.
    setSession(s ? { mode: s.mode, userId: s.userId, savedAt: s.savedAt } : null);
    // The saved secret is never kept in component state; only whether one exists.
    setProvider(p ? { url: p.url, hasSecret: Boolean(p.secret) } : null);
    return { s, p };
  }, []);

  useEffect(() => {
    let active = true;
    loadSaved()
      .then(({ s, p }) => {
        if (!active) return;
        if (s) setMode(s.mode);
        if (p) setProviderUrl(p.url);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [loadSaved]);

  // When the sign-in finishes (the app was brought back by the deep link), show the saved token's facts
  useEffect(() => {
    if (login.phase === 'DONE') void loadSaved();
  }, [login.phase, loadSaved]);

  const restartFeed = () => {
    void kiteFeedSocket.retry();
  };

  const save = async () => {
    setMessage(null);
    setTestResult(null);
    if (mode === 'ENCTOKEN' ? token.trim().length === 0 : apiKey.trim().length === 0 || accessToken.trim().length === 0) {
      setMessage(mode === 'ENCTOKEN' ? 'Paste your token (or the whole WebSocket URL) first.' : 'Both api_key and access_token are required.');
      return;
    }
    if (!(await confirmCredentialChange('Authenticate to update the Zerodha token'))) {
      setMessage('Biometric verification is required to update the token.');
      return;
    }
    setBusy('save');
    try {
      const state = mode === 'ENCTOKEN' ? await kiteAuth.connectWithEnctoken(token, userId || undefined) : await kiteAuth.connectWithAccessToken(apiKey, accessToken);
      await loadSaved();
      if (state.status === 'VALID') {
        setToken('');
        setUserId('');
        setApiKey('');
        setAccessToken('');
        setMessage('Connected. The live feed is starting.');
        restartFeed();
      } else {
        setMessage(state.message ?? 'Zerodha did not accept this token.');
      }
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy('test');
    setTestResult(null);
    try {
      const state = await kiteAuth.validate();
      const saved = await kiteVault.getSession();
      const lines = [`Zerodha API: ${state.status === 'VALID' ? `OK${state.userName ? ` (${state.userName})` : ''}` : (state.message ?? STATUS_LABEL[state.status])}`];
      if (saved) {
        const ws = await testKiteFeedConnection(saved);
        lines.push(`Live feed: ${ws.ok ? `OK (${ws.latencyMs} ms)` : (ws.error ?? 'failed')}`);
      }
      setTestResult(lines.join('\n'));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    await kiteAuth.disconnect();
    kiteFeedSocket.stop();
    await loadSaved();
    setMessage('Token removed from this phone.');
    setTestResult(null);
  };

  const saveProvider = async () => {
    setProviderMessage(null);
    const url = providerUrl.trim();
    if (!/^https:\/\//i.test(url)) {
      setProviderMessage('The token service URL must start with https://');
      return;
    }
    if (!(await confirmCredentialChange('Authenticate to save the token service'))) {
      setProviderMessage('Biometric verification is required to save the token service.');
      return;
    }
    // An empty secret box keeps the secret that is already saved.
    const existing = await kiteVault.getProvider();
    await kiteVault.saveProvider({ url, secret: providerSecret.trim() || existing?.secret || '' });
    setProviderSecret('');
    await loadSaved();
    setProviderMessage('Token service saved.');
  };

  const removeProvider = async () => {
    await kiteVault.clearProvider();
    setProviderUrl('');
    setProviderSecret('');
    await loadSaved();
    setProviderMessage('Token service removed.');
  };

  const fetchToken = async () => {
    setBusy('fetch');
    setProviderMessage(null);
    try {
      const state = await kiteAuth.refreshFromProvider();
      await loadSaved();
      if (state.status === 'VALID') {
        setProviderMessage('Fetched a fresh token and connected.');
        restartFeed();
      } else {
        setProviderMessage(state.message ?? 'The token service did not return a usable token.');
      }
    } finally {
      setBusy(null);
    }
  };

  const statusColor =
    auth.status === 'VALID' ? colors.bullish : auth.status === 'VALIDATING' || auth.status === 'UNCONFIGURED' ? colors.textMuted : colors.bearish;
  const feedColor = feed.status === 'STREAMING' ? colors.bullish : feed.status === 'CONNECTING' ? colors.warning : colors.textMuted;
  const fieldProps = { placeholderTextColor: colors.textMuted, autoCapitalize: 'none' as const, autoCorrect: false, secureTextEntry: !showSecrets };

  return (
    <View style={styles.card}>
      <View style={styles.rowBetween}>
        <View style={{ flex: 1, paddingRight: 8 }}>
          <Text style={styles.title}>Zerodha Kite connection</Text>
          <Text style={styles.sub}>
            {session
              ? `Saved: ${session.mode === 'ACCESS_TOKEN' ? 'Kite Connect access token' : 'web-session token'}${session.userId ? ` for ${session.userId}` : ''}, ${savedAtText(session.savedAt)} (hidden)`
              : 'No token saved on this phone'}
          </Text>
        </View>
        <View style={[styles.badge, { borderColor: statusColor }]}>
          <Text style={[styles.badgeText, { color: statusColor }]} testID="kite-status">
            {STATUS_LABEL[auth.status]}
          </Text>
        </View>
      </View>

      {auth.status === 'VALID' && (auth.userName || auth.userId) ? (
        <Text style={styles.sub} testID="kite-user">
          Signed in as {auth.userName ?? auth.userId}
          {auth.userName && auth.userId ? ` (${auth.userId})` : ''}
        </Text>
      ) : null}
      {auth.message ? (
        <Text style={[styles.sub, { color: auth.status === 'VALID' ? colors.textMuted : colors.warning }]} testID="kite-auth-message">
          {auth.message}
        </Text>
      ) : null}
      <View style={styles.rowBetween}>
        <Text style={styles.sub}>Live feed</Text>
        <Text style={[styles.sub, { color: feedColor, fontWeight: '700' }]} testID="kite-feed-status">
          {FEED_LABEL[feed.status] ?? feed.status}
          {feed.status === 'STREAMING' && feed.latencyMs !== null ? ` · ${feed.latencyMs} ms` : ''}
        </Text>
      </View>
      {feed.lastError && feed.status !== 'STREAMING' ? (
        <Text style={[styles.sub, { color: colors.warning }]} testID="kite-feed-error">
          {feed.lastError}
        </Text>
      ) : null}

      <Text style={styles.label}>AUTH MODE</Text>
      <View style={styles.row}>
        {(['ENCTOKEN', 'ACCESS_TOKEN'] as const).map((m) => (
          <TouchableOpacity key={m} style={[styles.modeBtn, mode === m && styles.modeBtnActive]} onPress={() => setMode(m)} testID={`kite-mode-${m}`}>
            <Text style={[styles.modeText, mode === m && styles.modeTextActive]}>{m === 'ENCTOKEN' ? 'Web session (enctoken)' : 'Kite Connect (official)'}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {mode === 'ENCTOKEN' ? (
        <View style={styles.warningBox} testID="kite-warning">
          <Text style={styles.warningTitle}>Unofficial, unsupported</Text>
          <Text style={styles.warningText}>{ENCTOKEN_WARNING}</Text>
        </View>
      ) : (
        <View style={styles.noteBox} testID="kite-official-note">
          <Text style={styles.noteText}>{ACCESS_TOKEN_NOTE}</Text>
        </View>
      )}

      {mode === 'ACCESS_TOKEN' ? (
        <View testID="kite-official-signin">
          <Text style={styles.label}>SIGN IN WITH ZERODHA</Text>
          <Text style={styles.sub}>{OFFICIAL_SIGNIN_NOTE}</Text>
          <TextInput
            style={styles.input}
            value={loginApiKey}
            onChangeText={setLoginApiKey}
            placeholder="Kite Connect api_key"
            testID="kite-login-apikey"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <TextInput
            style={styles.input}
            value={loginBackend}
            onChangeText={setLoginBackend}
            placeholder="https://kite-token-worker.your-name.workers.dev"
            testID="kite-login-backend"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
          />
          {loginBackend.trim().length > 0 ? (
            <Text style={styles.sub} testID="kite-login-callback">
              Register this as the Redirect URL in the Kite developer console: {callbackUrlFor(loginBackend)}
            </Text>
          ) : null}
          <TouchableOpacity
            style={[styles.btn, styles.btnPrimary, (login.phase === 'WAITING' || login.phase === 'REDEEMING') && styles.disabled]}
            onPress={signIn}
            disabled={login.phase === 'WAITING' || login.phase === 'REDEEMING'}
            testID="kite-login-start"
          >
            {login.phase === 'REDEEMING' ? (
              <ActivityIndicator size="small" color={colors.obsidian} />
            ) : (
              <Text style={styles.btnPrimaryText}>Sign in with Zerodha</Text>
            )}
          </TouchableOpacity>
          {login.message ? (
            <Text style={[styles.message, { color: login.phase === 'ERROR' ? colors.warning : colors.textMuted }]} testID="kite-login-message">
              {login.message}
            </Text>
          ) : null}
          <View style={styles.divider} />
          <Text style={styles.label}>OR ENTER A TOKEN YOURSELF</Text>
        </View>
      ) : null}

      {mode === 'ENCTOKEN' ? (
        <View testID="kite-weblogin-section">
          <TouchableOpacity style={[styles.btn, styles.btnPrimary, busy !== null && styles.disabled]} onPress={openWebLogin} disabled={busy !== null} testID="kite-weblogin-open">
            <Text style={styles.btnPrimaryText}>Log in to Zerodha here (free, no API key)</Text>
          </TouchableOpacity>
          <Text style={styles.sub}>
            Opens the Kite website in the app. You type your password and two-factor code on Zerodha's page; the app then
            picks up the session and removes it from the browser.
          </Text>
          <View style={styles.divider} />
          <Text style={styles.label}>OR PASTE A TOKEN YOURSELF</Text>
        </View>
      ) : null}

      <View style={styles.rowBetween}>
        <Text style={styles.label}>{mode === 'ENCTOKEN' ? 'ENCTOKEN OR WEBSOCKET URL' : 'API KEY AND ACCESS TOKEN'}</Text>
        <TouchableOpacity onPress={() => setShowSecrets((v) => !v)} testID="kite-toggle-visible">
          <Text style={styles.link}>{showSecrets ? 'Hide' : 'Show'}</Text>
        </TouchableOpacity>
      </View>
      {mode === 'ENCTOKEN' ? (
        <>
          <TextInput
            style={styles.input}
            value={token}
            onChangeText={setToken}
            placeholder="Paste the token, or the whole wss://ws.zerodha.com/?... URL"
            testID="kite-token-input"
            {...fieldProps}
          />
          <TextInput
            style={styles.input}
            value={userId}
            onChangeText={setUserId}
            placeholder="User id, e.g. AB1234 (optional)"
            testID="kite-userid-input"
            placeholderTextColor={colors.textMuted}
            autoCapitalize="characters"
            autoCorrect={false}
          />
        </>
      ) : (
        <>
          <TextInput style={styles.input} value={apiKey} onChangeText={setApiKey} placeholder="api_key" testID="kite-apikey-input" {...fieldProps} />
          <TextInput style={styles.input} value={accessToken} onChangeText={setAccessToken} placeholder="access_token" testID="kite-accesstoken-input" {...fieldProps} />
        </>
      )}

      <View style={styles.row}>
        <TouchableOpacity style={[styles.btn, styles.btnPrimary, busy !== null && styles.disabled]} onPress={save} disabled={busy !== null} testID="kite-save">
          {busy === 'save' ? <ActivityIndicator size="small" color={colors.obsidian} /> : <Text style={styles.btnPrimaryText}>Save & Connect</Text>}
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, busy !== null && styles.disabled]} onPress={test} disabled={busy !== null} testID="kite-test">
          {busy === 'test' ? <ActivityIndicator size="small" color={colors.textPrimary} /> : <Text style={styles.btnText}>Test connection</Text>}
        </TouchableOpacity>
      </View>
      <View style={styles.row}>
        <TouchableOpacity style={styles.btn} onPress={restartFeed} testID="kite-retry-feed">
          <Text style={styles.btnText}>Retry feed</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, !session && styles.disabled]} onPress={remove} disabled={!session} testID="kite-remove">
          <Text style={[styles.btnText, { color: colors.bearish }]}>Remove token</Text>
        </TouchableOpacity>
      </View>
      {message ? (
        <Text style={styles.message} testID="kite-message">
          {message}
        </Text>
      ) : null}
      {testResult ? (
        <Text style={styles.message} testID="kite-test-result">
          {testResult}
        </Text>
      ) : null}

      <View style={styles.divider} />
      <Text style={styles.title}>Token service (optional)</Text>
      <Text style={styles.sub}>
        An HTTPS endpoint under your own control that returns a fresh token, so you do not have to paste one every
        morning. It answers {'{ "enctoken": "...", "user_id": "AB1234" }'} or {'{ "api_key": "...", "access_token": "..." }'}.
        The secret is sent as a bearer token and is stored only in the phone's secure keystore.
      </Text>
      <TextInput
        style={styles.input}
        value={providerUrl}
        onChangeText={setProviderUrl}
        placeholder="https://your-server.example/kite-token"
        testID="kite-provider-url"
        placeholderTextColor={colors.textMuted}
        autoCapitalize="none"
        autoCorrect={false}
      />
      <TextInput
        style={styles.input}
        value={providerSecret}
        onChangeText={setProviderSecret}
        placeholder={provider?.hasSecret ? 'Bearer secret saved (type to replace)' : 'Bearer secret'}
        testID="kite-provider-secret"
        {...fieldProps}
      />
      <View style={styles.row}>
        <TouchableOpacity style={styles.btn} onPress={saveProvider} testID="kite-provider-save">
          <Text style={styles.btnText}>Save service</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.btn, (!provider || busy !== null) && styles.disabled]} onPress={fetchToken} disabled={!provider || busy !== null} testID="kite-provider-fetch">
          {busy === 'fetch' ? <ActivityIndicator size="small" color={colors.textPrimary} /> : <Text style={styles.btnText}>Fetch token</Text>}
        </TouchableOpacity>
      </View>
      {provider ? (
        <TouchableOpacity onPress={removeProvider} testID="kite-provider-remove">
          <Text style={[styles.link, { color: colors.bearish }]}>Remove token service</Text>
        </TouchableOpacity>
      ) : null}
      {providerMessage ? (
        <Text style={styles.message} testID="kite-provider-message">
          {providerMessage}
        </Text>
      ) : null}
      <KiteWebLoginModal
        visible={webLoginOpen}
        onClose={() => setWebLoginOpen(false)}
        onConnected={() => {
          void loadSaved();
          setMessage('Connected. The live feed is starting.');
          restartFeed();
        }}
      />
    </View>
  );
}

const useThemedStyles = createThemedStyles((colors) => ({
  card: { backgroundColor: colors.card, borderRadius: 8, borderWidth: 1, borderColor: colors.cardBorder, padding: 14, marginBottom: 16 },
  row: { flexDirection: 'row', gap: 8, marginBottom: 8 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  title: { color: colors.textPrimary, fontSize: 14, fontWeight: '700', marginBottom: 2 },
  sub: { color: colors.textMuted, fontSize: 11, lineHeight: 16, marginBottom: 6 },
  label: { color: colors.textMuted, fontSize: 9, fontWeight: '700', letterSpacing: 0.5, marginTop: 8, marginBottom: 4 },
  link: { color: colors.cyan, fontSize: 11, fontWeight: '700' },
  badge: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  badgeText: { fontSize: 10, fontWeight: '800' },
  modeBtn: { flex: 1, backgroundColor: colors.surfaceSubtle, borderWidth: 1, borderColor: colors.cardBorder, borderRadius: 6, paddingVertical: 9, alignItems: 'center' },
  modeBtnActive: { backgroundColor: colors.surfaceHover, borderColor: colors.borderActive },
  modeText: { color: colors.textSecondary, fontSize: 11, fontWeight: '600' },
  modeTextActive: { color: colors.textPrimary, fontWeight: '800' },
  warningBox: { backgroundColor: colors.warningSubtle, borderWidth: 1, borderColor: colors.warning, borderRadius: 6, padding: 10, marginBottom: 6 },
  warningTitle: { color: colors.warning, fontSize: 11, fontWeight: '800', marginBottom: 3 },
  warningText: { color: colors.textPrimary, fontSize: 11, lineHeight: 16 },
  noteBox: { backgroundColor: colors.surfaceSubtle, borderLeftWidth: 3, borderLeftColor: colors.cyan, borderRadius: 6, padding: 10, marginBottom: 6 },
  noteText: { color: colors.textSecondary, fontSize: 11, lineHeight: 16 },
  input: { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.cardBorder, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 8, color: colors.textPrimary, fontSize: 12, marginBottom: 8 },
  btn: { flex: 1, backgroundColor: colors.surfaceSubtle, borderWidth: 1, borderColor: colors.cardBorder, borderRadius: 6, paddingVertical: 10, alignItems: 'center', justifyContent: 'center' },
  btnPrimary: { backgroundColor: colors.bullish, borderColor: colors.bullish },
  btnText: { color: colors.textPrimary, fontSize: 11, fontWeight: '700' },
  btnPrimaryText: { color: colors.obsidian, fontSize: 11, fontWeight: '800' },
  disabled: { opacity: 0.5 },
  message: { color: colors.textSecondary, fontSize: 11, lineHeight: 16, marginTop: 2, marginBottom: 4 },
  divider: { height: 1, backgroundColor: colors.divider, marginVertical: 12 },
}));
