/**
 * Official Kite Connect sign-in.
 *
 * The user logs in on Zerodha's own page in the system browser, so this app never sees the password or the two-factor
 * code. Zerodha sends the browser to a token service the user controls (see backend/kite-token-worker), which holds the
 * api_secret, exchanges the request_token and sends the browser back here with a one-time code. The code is redeemed
 * with a PKCE verifier that only this app knows, so a different app that intercepts the deep link gets nothing.
 *
 * No part of this reads, copies or automates the web-session cookie.
 */

import CryptoJS from 'crypto-js';
import {
  kiteVault,
  type KiteCredentialVault,
  type KiteLoginConfig,
  type KitePendingLogin,
} from './KiteCredentialVault';
import { kiteAuth, type KiteAuthService } from './KiteAuthService';

export const LOGIN_URL = 'https://kite.zerodha.com/connect/login';
export const REDIRECT_HOST = 'kite-auth';
/** A sign-in must come back within this long, or the returning link is ignored. */
export const PENDING_TTL_MS = 10 * 60 * 1000;
const REDEEM_TIMEOUT_MS = 12000;

export type LoginPhase = 'IDLE' | 'WAITING' | 'REDEEMING' | 'DONE' | 'ERROR';

export interface LoginState {
  phase: LoginPhase;
  message: string | null;
}

export function toBase64Url(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += alphabet[b0 >> 2] + alphabet[((b0 & 3) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) out += alphabet[((b1 & 15) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) out += alphabet[b2 & 63];
  }
  return out;
}

/** PKCE S256 challenge: base64url(SHA-256(verifier)). */
export function pkceChallenge(verifier: string): string {
  const base64 = CryptoJS.SHA256(verifier).toString(CryptoJS.enc.Base64);
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function isValidBackendUrl(url: string): boolean {
  return /^https:\/\/[A-Za-z0-9.-]+(:\d{2,5})?(\/[A-Za-z0-9._~\-/]*)?$/.test((url ?? '').trim());
}

export function isValidApiKey(key: string): boolean {
  return /^[A-Za-z0-9]{8,40}$/.test((key ?? '').trim());
}

/** The URL to register as the Redirect URL in the Kite developer console. */
export function callbackUrlFor(backendUrl: string): string {
  return `${backendUrl.trim().replace(/\/+$/, '')}/callback`;
}

/** Builds the Zerodha login URL; `st` and `cc` come back to the token service through redirect_params. */
export function buildLoginUrl(apiKey: string, state: string, challenge: string): string {
  const redirectParams = encodeURIComponent(`st=${state}&cc=${challenge}`);
  return `${LOGIN_URL}?v=3&api_key=${encodeURIComponent(apiKey.trim())}&redirect_params=${redirectParams}`;
}

/** Parses `scheme://kite-auth?code=..&state=..`; null when the link is not a Kite sign-in return. */
export function parseReturnLink(url: string): { code?: string; state?: string; error?: string } | null {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)\/?(?:\?([^#]*))?/i.exec(url ?? '');
  if (!m || m[1] !== REDIRECT_HOST) return null;
  const params: Record<string, string> = {};
  for (const part of (m[2] ?? '').split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const k = eq < 0 ? part : part.slice(0, eq);
    let v = eq < 0 ? '' : part.slice(eq + 1);
    try {
      v = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      // keep the raw value
    }
    params[k] = v;
  }
  return { code: params.code, state: params.state, error: params.error };
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

type FetchLike = (url: string, init?: any) => Promise<any>;

export interface KiteLoginDeps {
  vault?: Pick<
    KiteCredentialVault,
    'getLoginConfig' | 'saveLoginConfig' | 'getPendingLogin' | 'savePendingLogin' | 'clearPendingLogin'
  >;
  auth?: Pick<KiteAuthService, 'connectWithAccessToken'>;
  openUrl?: (url: string) => Promise<unknown>;
  fetchImpl?: FetchLike;
  randomBytes?: (n: number) => Uint8Array;
  now?: () => number;
  timeoutMs?: number;
}

function defaultRandomBytes(n: number): Uint8Array {
  // Loaded lazily so tests and tooling that never start a sign-in do not need the native module
  const Crypto = require('expo-crypto');
  return Crypto.getRandomBytes(n);
}

export class KiteOfficialLogin {
  private state: LoginState = { phase: 'IDLE', message: null };
  private listeners = new Set<(s: LoginState) => void>();
  private lastHandledCode: string | null = null;
  private readonly deps: Required<KiteLoginDeps>;

  constructor(deps: KiteLoginDeps = {}) {
    this.deps = {
      vault: deps.vault ?? kiteVault,
      auth: deps.auth ?? kiteAuth,
      openUrl: deps.openUrl ?? ((url) => require('react-native').Linking.openURL(url)),
      fetchImpl: deps.fetchImpl ?? ((url, init) => fetch(url, init)),
      randomBytes: deps.randomBytes ?? defaultRandomBytes,
      now: deps.now ?? Date.now,
      timeoutMs: deps.timeoutMs ?? REDEEM_TIMEOUT_MS,
    };
  }

  public getState(): LoginState {
    return { ...this.state };
  }

  public subscribe(listener: (s: LoginState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private set(phase: LoginPhase, message: string | null): void {
    this.state = { phase, message };
    const snapshot = this.getState();
    this.listeners.forEach((l) => {
      try {
        l(snapshot);
      } catch {
        // one failing listener must not block the rest
      }
    });
  }

  public async saveConfig(cfg: KiteLoginConfig): Promise<{ ok: boolean; message: string }> {
    if (!isValidApiKey(cfg.apiKey)) return { ok: false, message: 'The api_key looks wrong (letters and digits only).' };
    if (!isValidBackendUrl(cfg.backendUrl)) return { ok: false, message: 'The token service URL must be an https:// address.' };
    await this.deps.vault.saveLoginConfig(cfg);
    return { ok: true, message: 'Saved.' };
  }

  /** Opens Zerodha's login in the system browser. The result arrives later through `handleUrl`. */
  public async start(): Promise<LoginState> {
    const cfg = await this.deps.vault.getLoginConfig();
    if (!cfg || !isValidApiKey(cfg.apiKey) || !isValidBackendUrl(cfg.backendUrl)) {
      this.set('ERROR', 'Enter the api_key and the https:// address of your token service first.');
      return this.getState();
    }
    const state = toBase64Url(this.deps.randomBytes(24));
    const verifier = toBase64Url(this.deps.randomBytes(32));
    const pending: KitePendingLogin = { state, verifier, expiresAt: this.deps.now() + PENDING_TTL_MS };
    await this.deps.vault.savePendingLogin(pending);
    this.lastHandledCode = null;
    try {
      await this.deps.openUrl(buildLoginUrl(cfg.apiKey, state, pkceChallenge(verifier)));
    } catch {
      await this.deps.vault.clearPendingLogin();
      this.set('ERROR', 'Could not open the browser.');
      return this.getState();
    }
    this.set('WAITING', 'Log in on the Zerodha page, then you will be brought back here.');
    return this.getState();
  }

  /**
   * Handles a deep link. Returns true when the link was a Kite sign-in return (so the caller knows it was consumed),
   * false for any other link.
   */
  public async handleUrl(url: string): Promise<boolean> {
    const link = parseReturnLink(url);
    if (!link) return false;
    if (link.code && link.code === this.lastHandledCode) return true; // Android can deliver the same link twice

    const pending = await this.deps.vault.getPendingLogin();
    if (!pending || pending.expiresAt < this.deps.now()) {
      if (pending) await this.deps.vault.clearPendingLogin();
      this.set('ERROR', 'That sign-in link is no longer valid. Start the sign-in again.');
      return true;
    }
    if (!link.state || !sameString(link.state, pending.state)) {
      // Not ours: a stray link must not cancel a sign-in that is still waiting for its real return
      this.set('ERROR', 'That sign-in did not start in this app. If you are signing in, finish it in the browser.');
      return true;
    }
    // One use: from here on this sign-in attempt is over, whatever happens next
    await this.deps.vault.clearPendingLogin();
    if (link.error || !link.code) {
      this.set('ERROR', 'Zerodha did not complete the sign-in.');
      return true;
    }
    this.lastHandledCode = link.code;

    const cfg = await this.deps.vault.getLoginConfig();
    if (!cfg) {
      this.set('ERROR', 'The token service address is missing.');
      return true;
    }

    this.set('REDEEMING', 'Finishing the sign-in...');
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.deps.timeoutMs) : null;
    let body: any;
    try {
      const res = await this.deps.fetchImpl(`${cfg.backendUrl}/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ code: link.code, verifier: pending.verifier }),
        signal: controller?.signal,
      });
      body = await res.json().catch(() => null);
      if (!res.ok) {
        this.set('ERROR', res.status === 400 ? 'The sign-in expired or was already used. Start it again.' : `The token service answered HTTP ${res.status}.`);
        return true;
      }
    } catch (err: any) {
      this.set('ERROR', err?.name === 'AbortError' ? 'The token service did not answer in time.' : 'Could not reach the token service.');
      return true;
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (!body?.access_token || !body?.api_key) {
      this.set('ERROR', 'The token service reply was incomplete.');
      return true;
    }
    const auth = await this.deps.auth.connectWithAccessToken(String(body.api_key), String(body.access_token));
    if (auth.status === 'VALID') this.set('DONE', `Signed in${auth.userName ? ` as ${auth.userName}` : ''}.`);
    else this.set('ERROR', auth.message ?? 'Zerodha did not accept the new token.');
    return true;
  }
}

export const kiteOfficialLogin = new KiteOfficialLogin();
