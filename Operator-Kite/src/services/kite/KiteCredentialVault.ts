/**
 * Kite credential vault. Backed exclusively by Android Keystore / iOS Keychain via expo-secure-store.
 * No AsyncStorage fallback, nothing is hardcoded, and no token is ever written to a log.
 */

import * as SecureStore from 'expo-secure-store';
import * as LocalAuthentication from 'expo-local-authentication';
import type { KiteAuthMode } from './kiteConstants';

const KEY_MODE = 'KITE_SECURE_AUTH_MODE';
const KEY_ENCTOKEN = 'KITE_SECURE_ENCTOKEN';
const KEY_USER_ID = 'KITE_SECURE_USER_ID';
const KEY_API_KEY = 'KITE_SECURE_API_KEY';
const KEY_ACCESS_TOKEN = 'KITE_SECURE_ACCESS_TOKEN';
const KEY_PROVIDER_URL = 'KITE_SECURE_PROVIDER_URL';
const KEY_PROVIDER_SECRET = 'KITE_SECURE_PROVIDER_SECRET';
const KEY_SAVED_AT = 'KITE_SECURE_SAVED_AT';
const KEY_STREAMER = 'KITE_SECURE_STREAMER_ENABLED';
const KEY_LOGIN_API_KEY = 'KITE_SECURE_LOGIN_API_KEY';
const KEY_LOGIN_BACKEND = 'KITE_SECURE_LOGIN_BACKEND';
const KEY_LOGIN_PENDING = 'KITE_SECURE_LOGIN_PENDING';

/** Settings of the official sign-in: the Kite Connect api_key (public) and the token service that holds the api_secret. */
export interface KiteLoginConfig {
  apiKey: string;
  /** HTTPS base URL of the token service, no trailing slash. */
  backendUrl: string;
}

/** A sign-in that was started and has not come back yet. The verifier is the PKCE secret and never leaves the phone. */
export interface KitePendingLogin {
  state: string;
  verifier: string;
  expiresAt: number;
}

export interface KiteSession {
  mode: KiteAuthMode;
  /** Web-session token (ENCTOKEN mode). */
  enctoken?: string;
  /** Zerodha user id, e.g. AB1234. Required in the ENCTOKEN WebSocket URL; read from the profile when absent. */
  userId?: string;
  /** Kite Connect api_key (ACCESS_TOKEN mode). */
  apiKey?: string;
  /** Kite Connect access_token (ACCESS_TOKEN mode). */
  accessToken?: string;
  /** Epoch ms at which the token was stored; tokens lapse at ~06:00 IST the next day. */
  savedAt?: number;
}

export interface KiteProviderConfig {
  /** HTTPS endpoint under the user's control that returns a fresh token. */
  url: string;
  /** Bearer secret that authorises this device to call the endpoint. */
  secret: string;
}

export interface StreamerTelemetry {
  status: 'STREAMING' | 'CONNECTING' | 'DISCONNECTED' | 'TOKEN_EXPIRED' | 'ERROR';
  lastTickTime: string | null;
  packetsReceived: number;
  latencyMs: number | null;
  lastError: string | null;
}

const clean = (v: string | null | undefined) => (v ?? '').replace(/[\s\r\n]+/g, '');

/**
 * Accepts whatever the user pastes into the token box and returns the parts it can identify:
 *  - a bare enctoken,
 *  - `enctoken <token>` (the Authorization header value),
 *  - the whole `wss://ws.zerodha.com/?...&user_id=..&enctoken=..` URL that the reference desktop app uses.
 * A token is URL-decoded only when it came out of a URL query string.
 */
export function parseConnectionInput(input: string): { enctoken: string; userId?: string } {
  const text = (input ?? '').trim();
  if (/^wss?:\/\//i.test(text) || (text.includes('enctoken=') && text.includes('&'))) {
    const query = text.includes('?') ? text.slice(text.indexOf('?') + 1) : text;
    const params: Record<string, string> = {};
    for (const part of query.split('&')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const k = part.slice(0, eq);
      let v = part.slice(eq + 1);
      try {
        v = decodeURIComponent(v.replace(/\+/g, '%2B'));
      } catch {
        // keep the raw value
      }
      params[k] = v;
    }
    return { enctoken: clean(params.enctoken), userId: clean(params.user_id) || undefined };
  }
  return { enctoken: clean(text.replace(/^enctoken\s+/i, '')) };
}

/** Zerodha user ids look like AB1234 or ABC123; anything else is rejected before it reaches a URL. */
export function isPlausibleUserId(id: string | null | undefined): boolean {
  return /^[A-Za-z]{1,3}\d{3,6}$/.test((id ?? '').trim());
}

/**
 * Epoch ms of the first 06:00 IST after `savedAt`, when Kite lapses tokens (regulatory daily expiry). `savedAt` is when
 * the token was stored here, never earlier than when it was issued, so this errs on the side of warning early.
 */
export function kiteTokenExpiryMs(savedAt: number): number {
  const IST = 5.5 * 3600 * 1000;
  const shifted = new Date(savedAt + IST);
  const sameDay0600 = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), 6, 0, 0) - IST;
  return savedAt < sameDay0600 ? sameDay0600 : sameDay0600 + 24 * 3600 * 1000;
}

/** Both Kite token kinds lapse at the first 06:00 IST after they were issued. */
export function isLikelyExpired(savedAt: number | undefined, now: number = Date.now()): boolean {
  if (!savedAt) return false;
  return now >= kiteTokenExpiryMs(savedAt);
}

const SECURE: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

export class KiteCredentialVault {
  private cache: KiteSession | null | undefined;
  private telemetry: StreamerTelemetry = {
    status: 'DISCONNECTED',
    lastTickTime: null,
    packetsReceived: 0,
    latencyMs: null,
    lastError: null,
  };

  public async getSession(): Promise<KiteSession | null> {
    if (this.cache !== undefined) return this.cache;
    try {
      const [mode, enctoken, userId, apiKey, accessToken, savedAt] = await Promise.all([
        SecureStore.getItemAsync(KEY_MODE),
        SecureStore.getItemAsync(KEY_ENCTOKEN),
        SecureStore.getItemAsync(KEY_USER_ID),
        SecureStore.getItemAsync(KEY_API_KEY),
        SecureStore.getItemAsync(KEY_ACCESS_TOKEN),
        SecureStore.getItemAsync(KEY_SAVED_AT),
      ]);
      const m: KiteAuthMode = mode === 'ACCESS_TOKEN' ? 'ACCESS_TOKEN' : 'ENCTOKEN';
      const usable = m === 'ENCTOKEN' ? !!enctoken : !!(apiKey && accessToken);
      this.cache = usable
        ? {
            mode: m,
            enctoken: enctoken || undefined,
            userId: userId || undefined,
            apiKey: apiKey || undefined,
            accessToken: accessToken || undefined,
            savedAt: savedAt ? Number(savedAt) : undefined,
          }
        : null;
    } catch {
      this.cache = null;
    }
    return this.cache;
  }

  /** Stores a session, replacing whatever was stored before. Values are sanitised; empty ones are removed. */
  public async saveSession(session: KiteSession): Promise<KiteSession> {
    const next: KiteSession = {
      mode: session.mode,
      enctoken: session.mode === 'ENCTOKEN' ? clean(session.enctoken) || undefined : undefined,
      userId: clean(session.userId).toUpperCase() || undefined,
      apiKey: session.mode === 'ACCESS_TOKEN' ? clean(session.apiKey) || undefined : undefined,
      accessToken: session.mode === 'ACCESS_TOKEN' ? clean(session.accessToken) || undefined : undefined,
      savedAt: session.savedAt ?? Date.now(),
    };
    const entries: Array<[string, string | undefined]> = [
      [KEY_MODE, next.mode],
      [KEY_ENCTOKEN, next.enctoken],
      [KEY_USER_ID, next.userId],
      [KEY_API_KEY, next.apiKey],
      [KEY_ACCESS_TOKEN, next.accessToken],
      [KEY_SAVED_AT, String(next.savedAt)],
    ];
    await Promise.all(
      entries.map(([k, v]) => (v ? SecureStore.setItemAsync(k, v, SECURE) : SecureStore.deleteItemAsync(k)))
    );
    this.cache = next;
    return next;
  }

  public async clearSession(): Promise<void> {
    await Promise.all(
      [KEY_MODE, KEY_ENCTOKEN, KEY_USER_ID, KEY_API_KEY, KEY_ACCESS_TOKEN, KEY_SAVED_AT].map((k) =>
        SecureStore.deleteItemAsync(k).catch(() => {})
      )
    );
    this.cache = null;
  }

  public async hasSession(): Promise<boolean> {
    return (await this.getSession()) !== null;
  }

  public async getProvider(): Promise<KiteProviderConfig | null> {
    try {
      const [url, secret] = await Promise.all([
        SecureStore.getItemAsync(KEY_PROVIDER_URL),
        SecureStore.getItemAsync(KEY_PROVIDER_SECRET),
      ]);
      return url ? { url, secret: secret ?? '' } : null;
    } catch {
      return null;
    }
  }

  public async saveProvider(cfg: KiteProviderConfig): Promise<void> {
    await SecureStore.setItemAsync(KEY_PROVIDER_URL, cfg.url.trim(), SECURE);
    if (cfg.secret) await SecureStore.setItemAsync(KEY_PROVIDER_SECRET, cfg.secret.trim(), SECURE);
    else await SecureStore.deleteItemAsync(KEY_PROVIDER_SECRET);
  }

  public async clearProvider(): Promise<void> {
    await SecureStore.deleteItemAsync(KEY_PROVIDER_URL).catch(() => {});
    await SecureStore.deleteItemAsync(KEY_PROVIDER_SECRET).catch(() => {});
  }

  public async getLoginConfig(): Promise<KiteLoginConfig | null> {
    try {
      const [apiKey, backendUrl] = await Promise.all([
        SecureStore.getItemAsync(KEY_LOGIN_API_KEY),
        SecureStore.getItemAsync(KEY_LOGIN_BACKEND),
      ]);
      return apiKey && backendUrl ? { apiKey, backendUrl } : null;
    } catch {
      return null;
    }
  }

  public async saveLoginConfig(cfg: KiteLoginConfig): Promise<void> {
    await Promise.all([
      SecureStore.setItemAsync(KEY_LOGIN_API_KEY, cfg.apiKey.trim(), SECURE),
      SecureStore.setItemAsync(KEY_LOGIN_BACKEND, cfg.backendUrl.trim().replace(/\/+$/, ''), SECURE),
    ]);
  }

  public async clearLoginConfig(): Promise<void> {
    await SecureStore.deleteItemAsync(KEY_LOGIN_API_KEY).catch(() => {});
    await SecureStore.deleteItemAsync(KEY_LOGIN_BACKEND).catch(() => {});
  }

  public async getPendingLogin(): Promise<KitePendingLogin | null> {
    try {
      const raw = await SecureStore.getItemAsync(KEY_LOGIN_PENDING);
      if (!raw) return null;
      const p = JSON.parse(raw) as KitePendingLogin;
      return p && typeof p.state === 'string' && typeof p.verifier === 'string' && typeof p.expiresAt === 'number' ? p : null;
    } catch {
      return null;
    }
  }

  public async savePendingLogin(p: KitePendingLogin): Promise<void> {
    await SecureStore.setItemAsync(KEY_LOGIN_PENDING, JSON.stringify(p), SECURE);
  }

  public async clearPendingLogin(): Promise<void> {
    await SecureStore.deleteItemAsync(KEY_LOGIN_PENDING).catch(() => {});
  }

  public async isStreamerEnabled(): Promise<boolean> {
    try {
      return (await SecureStore.getItemAsync(KEY_STREAMER)) !== 'false';
    } catch {
      return true;
    }
  }

  public async setStreamerEnabled(enabled: boolean): Promise<void> {
    await SecureStore.setItemAsync(KEY_STREAMER, String(enabled), SECURE);
  }

  /** Fails closed: a device with no biometric hardware or enrolment is refused. Used before actions that move money. */
  public async authenticateStrict(promptMessage: string): Promise<boolean> {
    try {
      if (!(await LocalAuthentication.hasHardwareAsync())) return false;
      if (!(await LocalAuthentication.isEnrolledAsync())) return false;
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage,
        cancelLabel: 'Cancel',
        disableDeviceFallback: false,
      });
      return result.success;
    } catch {
      return false;
    }
  }

  public getTelemetry(): StreamerTelemetry {
    return { ...this.telemetry };
  }

  public updateTelemetry(partial: Partial<StreamerTelemetry>): void {
    this.telemetry = { ...this.telemetry, ...partial };
  }
}

export const kiteVault = new KiteCredentialVault();
