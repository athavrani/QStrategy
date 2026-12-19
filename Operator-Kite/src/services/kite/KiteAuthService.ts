/**
 * Kite authentication and connection state.
 *
 * Two modes, kept strictly separate (see KITE_AUTH_NOTES.md):
 *  - ENCTOKEN      web-session token, as the reference desktop app does. Undocumented and unsupported by Zerodha.
 *  - ACCESS_TOKEN  Kite Connect api_key + access_token. Documented. The api_secret is never needed on the device.
 *
 * This module never logs a token and never falls back from one mode to the other.
 */

import {
  KITE_OFFICIAL_ENDPOINTS,
  KITE_WEB_ENDPOINTS,
  KITE_WEB_WS_PARAMS,
  type KiteAuthMode,
  type KiteEndpoints,
} from './kiteConstants';
import {
  isLikelyExpired,
  isPlausibleUserId,
  kiteVault,
  parseConnectionInput,
  type KiteCredentialVault,
  type KiteSession,
} from './KiteCredentialVault';

export type KiteAuthStatus = 'UNCONFIGURED' | 'VALIDATING' | 'VALID' | 'INVALID' | 'EXPIRED' | 'UNREACHABLE';

export interface KiteAuthState {
  status: KiteAuthStatus;
  mode: KiteAuthMode | null;
  userId: string | null;
  userName: string | null;
  /** Human-readable reason for the current status; never contains a token. */
  message: string | null;
  checkedAt: number | null;
}

export type KiteErrorKind = 'TOKEN' | 'RATE_LIMIT' | 'PERMISSION' | 'NETWORK' | 'HTTP';

export class KiteApiError extends Error {
  constructor(
    message: string,
    public readonly kind: KiteErrorKind,
    public readonly status: number = 0,
    public readonly errorType?: string
  ) {
    super(message);
    this.name = 'KiteApiError';
  }
}

/** Maps a failed Kite REST response to an error kind. 403 is Kite's TokenException status. */
export function classifyKiteFailure(status: number, errorType?: string): KiteErrorKind {
  if (status === 403 || errorType === 'TokenException') return 'TOKEN';
  if (status === 429) return 'RATE_LIMIT';
  if (errorType === 'PermissionException' || status === 401) return 'PERMISSION';
  return 'HTTP';
}

type FetchLike = (url: string, init?: any) => Promise<any>;

export interface KiteAuthDeps {
  fetchImpl?: FetchLike;
  vault?: Pick<KiteCredentialVault, 'getSession' | 'saveSession' | 'clearSession' | 'getProvider'>;
  now?: () => number;
  timeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 10000;

export function endpointsFor(mode: KiteAuthMode): KiteEndpoints {
  return mode === 'ACCESS_TOKEN' ? KITE_OFFICIAL_ENDPOINTS : KITE_WEB_ENDPOINTS;
}

/** Authorization headers for a REST call. */
export function buildAuthHeaders(session: KiteSession): Record<string, string> {
  if (session.mode === 'ACCESS_TOKEN') {
    return {
      'X-Kite-Version': '3',
      Authorization: `token ${session.apiKey ?? ''}:${session.accessToken ?? ''}`,
    };
  }
  return { Authorization: `enctoken ${session.enctoken ?? ''}` };
}

/**
 * WebSocket URL. ENCTOKEN reproduces the reference app's URL (api_key=kitefront, user_id, enctoken, uid, ...);
 * ACCESS_TOKEN is the documented `wss://ws.kite.trade?api_key=..&access_token=..`.
 */
export function buildWsUrl(session: KiteSession, nowMs: number = Date.now()): string {
  const enc = encodeURIComponent;
  if (session.mode === 'ACCESS_TOKEN') {
    return `${KITE_OFFICIAL_ENDPOINTS.ws}?api_key=${enc(session.apiKey ?? '')}&access_token=${enc(session.accessToken ?? '')}`;
  }
  const p = KITE_WEB_WS_PARAMS;
  return (
    `${KITE_WEB_ENDPOINTS.ws}/?api_key=${p.api_key}` +
    `&user_id=${enc(session.userId ?? '')}` +
    `&enctoken=${enc(session.enctoken ?? '')}` +
    `&uid=${nowMs}` +
    `&user-agent=${p['user-agent']}&version=${p.version}`
  );
}

/** Whether a session has everything its WebSocket needs. */
export function isSessionComplete(session: KiteSession | null): session is KiteSession {
  if (!session) return false;
  if (session.mode === 'ACCESS_TOKEN') return !!(session.apiKey && session.accessToken);
  return !!(session.enctoken && session.userId);
}

const initialState = (): KiteAuthState => ({
  status: 'UNCONFIGURED',
  mode: null,
  userId: null,
  userName: null,
  message: null,
  checkedAt: null,
});

export class KiteAuthService {
  private state: KiteAuthState = initialState();
  private listeners = new Set<(s: KiteAuthState) => void>();
  private readonly fetchImpl: FetchLike;
  private readonly vault: NonNullable<KiteAuthDeps['vault']>;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(deps: KiteAuthDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.vault = deps.vault ?? kiteVault;
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  public getState(): KiteAuthState {
    return { ...this.state };
  }

  public subscribe(listener: (s: KiteAuthState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(patch: Partial<KiteAuthState>): void {
    this.state = { ...this.state, ...patch, checkedAt: this.now() };
    const snapshot = this.getState();
    this.listeners.forEach((l) => {
      try {
        l(snapshot);
      } catch {
        // one failing listener must not block the rest
      }
    });
  }

  /** Authenticated request against the session's REST base. Throws KiteApiError with a classified kind. */
  public async request(
    session: KiteSession,
    path: string,
    init: { method?: string; body?: string; headers?: Record<string, string> } = {}
  ): Promise<any> {
    const url = `${endpointsFor(session.mode).rest}${path}`;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    let res: any;
    try {
      res = await this.fetchImpl(url, {
        method: init.method ?? 'GET',
        headers: { ...buildAuthHeaders(session), ...(init.headers ?? {}) },
        body: init.body,
        signal: controller?.signal,
      });
    } catch (err: any) {
      throw new KiteApiError(
        err?.name === 'AbortError' ? 'Request to Zerodha timed out' : `Network error: ${String(err?.message ?? err).slice(0, 120)}`,
        'NETWORK'
      );
    } finally {
      if (timer) clearTimeout(timer);
    }

    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok || json?.status === 'error') {
      const errorType: string | undefined = json?.error_type;
      const message = String(json?.message ?? `HTTP ${res.status}`).slice(0, 160);
      throw new KiteApiError(message, classifyKiteFailure(res.status, errorType), res.status, errorType);
    }
    return json;
  }

  /** Checks a session against /user/profile and updates the connection state. */
  public async validate(session?: KiteSession | null): Promise<KiteAuthState> {
    const s = session ?? (await this.vault.getSession());
    if (!s) {
      this.setState({ ...initialState(), message: 'No Zerodha token saved' });
      return this.getState();
    }
    const sessionMode = s.mode;
    if (sessionMode === 'ACCESS_TOKEN' && !isSessionComplete(s)) {
      this.setState({ status: 'INVALID', mode: sessionMode, message: 'api_key and access_token are both required' });
      return this.getState();
    }
    if (isLikelyExpired(s.savedAt, this.now())) {
      // Tokens lapse at 06:00 IST; the server decides, but say so up front so the user is not left guessing
      this.setState({ status: 'VALIDATING', mode: s.mode, message: 'Token is from before today 06:00 IST; checking' });
    } else {
      this.setState({ status: 'VALIDATING', mode: s.mode, message: null });
    }

    try {
      const json = await this.request(s, '/user/profile');
      const data = json?.data ?? {};
      const userId = String(data.user_id ?? s.userId ?? '').toUpperCase() || null;
      if (s.mode === 'ENCTOKEN' && userId && s.userId !== userId) {
        await this.vault.saveSession({ ...s, userId });
      }
      this.setState({
        status: 'VALID',
        mode: s.mode,
        userId,
        userName: data.user_shortname ?? data.user_name ?? null,
        message: null,
      });
    } catch (err: any) {
      this.applyFailure(s.mode, err);
    }
    return this.getState();
  }

  /** Called by the REST client and the WebSocket when Zerodha rejects the token mid-session. */
  public reportTokenRejected(reason?: string): void {
    this.setState({
      status: 'EXPIRED',
      message: reason ?? 'Zerodha rejected the token. It may have expired (06:00 IST) or been logged out.',
    });
  }

  private applyFailure(mode: KiteAuthMode, err: any): void {
    const kind: KiteErrorKind = err instanceof KiteApiError ? err.kind : 'NETWORK';
    const message = err instanceof KiteApiError ? err.message : 'Could not reach Zerodha';
    if (kind === 'TOKEN') {
      this.setState({
        status: 'EXPIRED',
        mode,
        message: `${message}. Tokens expire at 06:00 IST or when you log out of Kite; paste a fresh one.`,
      });
    } else if (kind === 'NETWORK' || kind === 'RATE_LIMIT') {
      this.setState({ status: 'UNREACHABLE', mode, message });
    } else {
      this.setState({ status: 'INVALID', mode, message });
    }
  }

  /** Saves a pasted token (bare, `enctoken ...` or the whole WebSocket URL) and validates it. */
  public async connectWithEnctoken(input: string, userIdOverride?: string): Promise<KiteAuthState> {
    const { enctoken, userId } = parseConnectionInput(input);
    const id = (userIdOverride || userId || '').trim();
    if (enctoken.length < 16) {
      this.setState({ status: 'INVALID', mode: 'ENCTOKEN', message: 'That does not look like an enctoken' });
      return this.getState();
    }
    if (id && !isPlausibleUserId(id)) {
      this.setState({ status: 'INVALID', mode: 'ENCTOKEN', message: 'User id looks wrong (expected like AB1234)' });
      return this.getState();
    }
    const saved = await this.vault.saveSession({ mode: 'ENCTOKEN', enctoken, userId: id || undefined });
    return this.validate(saved);
  }

  /** Saves a Kite Connect api_key + access_token pair and validates it. */
  public async connectWithAccessToken(apiKey: string, accessToken: string): Promise<KiteAuthState> {
    const key = (apiKey ?? '').trim();
    const token = (accessToken ?? '').trim();
    if (!key || !token) {
      this.setState({ status: 'INVALID', mode: 'ACCESS_TOKEN', message: 'api_key and access_token are both required' });
      return this.getState();
    }
    const saved = await this.vault.saveSession({ mode: 'ACCESS_TOKEN', apiKey: key, accessToken: token });
    return this.validate(saved);
  }

  /**
   * Fetches a fresh token from a backend the user controls and validates it. The endpoint must be HTTPS and answer
   * `{ "enctoken": "...", "user_id": "AB1234" }` or `{ "api_key": "...", "access_token": "..." }`, optionally under `data`.
   */
  public async refreshFromProvider(): Promise<KiteAuthState> {
    const cfg = await this.vault.getProvider();
    if (!cfg) {
      this.setState({ status: 'UNCONFIGURED', message: 'No token service is configured' });
      return this.getState();
    }
    if (!/^https:\/\//i.test(cfg.url)) {
      this.setState({ status: 'INVALID', message: 'The token service URL must start with https://' });
      return this.getState();
    }

    this.setState({ status: 'VALIDATING', message: 'Fetching a token from your service' });
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    let body: any;
    try {
      const res = await this.fetchImpl(cfg.url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...(cfg.secret ? { Authorization: `Bearer ${cfg.secret}` } : {}) },
        signal: controller?.signal,
      });
      if (!res.ok) {
        this.setState({ status: 'UNREACHABLE', message: `Token service answered HTTP ${res.status}` });
        return this.getState();
      }
      body = await res.json();
    } catch (err: any) {
      this.setState({
        status: 'UNREACHABLE',
        message: err?.name === 'AbortError' ? 'Token service timed out' : 'Could not reach the token service',
      });
      return this.getState();
    } finally {
      if (timer) clearTimeout(timer);
    }

    const d = body?.data && typeof body.data === 'object' ? body.data : body;
    if (d?.enctoken && typeof d.enctoken === 'string') {
      return this.connectWithEnctoken(d.enctoken, typeof d.user_id === 'string' ? d.user_id : undefined);
    }
    if (d?.api_key && d?.access_token) {
      return this.connectWithAccessToken(String(d.api_key), String(d.access_token));
    }
    this.setState({ status: 'INVALID', message: 'Token service reply has no enctoken or api_key/access_token' });
    return this.getState();
  }

  public async disconnect(): Promise<void> {
    await this.vault.clearSession();
    this.setState({ ...initialState(), message: 'Token removed' });
  }
}

export const kiteAuth = new KiteAuthService();
