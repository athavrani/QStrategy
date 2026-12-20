/**
 * Unofficial sign-in: log in on kite.zerodha.com inside the app and read the web-session `enctoken` cookie natively.
 *
 * This is the same web-session token the Zerodha desktop reference app uses (see KITE_AUTH_NOTES.md): undocumented,
 * not a supported API, and possibly outside Zerodha's terms. It exists because the official Kite Connect API needs a
 * paid subscription. The official sign-in (KiteOfficialLogin) is the supported alternative.
 *
 * Safeguards kept here:
 *  - the page may only navigate inside https://kite.zerodha.com, nothing else is loaded in the main frame;
 *  - no script is ever injected into the page, so the app cannot see what is typed into the login form;
 *  - the token is read once from the native cookie store, handed straight to the vault, and never logged or shown;
 *  - the cookies are wiped from the WebView afterwards, so no web session is left behind in the app.
 */

export const KITE_WEB_HOST = 'kite.zerodha.com';
export const KITE_WEB_ORIGIN = `https://${KITE_WEB_HOST}`;
export const KITE_WEB_LOGIN_URL = `${KITE_WEB_ORIGIN}/`;

export interface CookieLike {
  value: string;
}
export type CookieJar = Record<string, CookieLike | undefined>;

const hostOf = (url: string): string | null => {
  const m = /^https:\/\/([^/?#:]+)(?::\d+)?(?:[/?#]|$)/i.exec(url ?? '');
  return m ? m[1].toLowerCase() : null;
};

/** The only places the login WebView may go: https pages of kite.zerodha.com. */
export function isAllowedNavigation(url: string): boolean {
  return hostOf(url) === KITE_WEB_HOST;
}

// Pages Kite shows only to a signed-in user. The login screen itself lives at "/".
const SIGNED_IN_PATH = /^\/(dashboard|positions|holdings|orders|funds|apps|marketwatch|portfolio|profile)(?:[/?#]|$)/i;

export function isSignedInUrl(url: string): boolean {
  if (!isAllowedNavigation(url)) return false;
  const path = (/^https:\/\/[^/?#]+(\/[^?#]*)?/i.exec(url)?.[1] ?? '/');
  return SIGNED_IN_PATH.test(path);
}

const TOKEN_RE = /^[A-Za-z0-9+/=_-]{16,512}$/;

/** Cookie values may be percent-encoded; the token itself is base64-like text. Returns null for anything else. */
export function readToken(raw: string | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (/%[0-9A-Fa-f]{2}/.test(value)) {
    try {
      value = decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  return TOKEN_RE.test(value) ? value : null;
}

export function pickSession(cookies: CookieJar | null | undefined): { enctoken: string; userId?: string } | null {
  const enctoken = readToken(cookies?.enctoken?.value);
  if (!enctoken) return null;
  const rawId = (cookies?.user_id?.value ?? '').trim();
  return { enctoken, userId: /^[A-Za-z]{1,3}\d{3,6}$/.test(rawId) ? rawId.toUpperCase() : undefined };
}

export interface WebLoginResult {
  ok: boolean;
  /** True when no session token was in the cookie store yet (the user is not signed in); the caller can try again. */
  notSignedIn?: boolean;
  message: string;
}

export interface WebLoginDeps {
  getCookies: (url: string) => Promise<CookieJar>;
  clearCookies: () => Promise<void>;
  connect: (enctoken: string, userId?: string) => Promise<{ status: string; message?: string | null }>;
}

/**
 * Reads the session from the cookie store, validates it with Zerodha and saves it. On success the WebView cookies are
 * wiped. The token only ever lives in local variables inside this call.
 */
export async function captureWebSession(deps: WebLoginDeps): Promise<WebLoginResult> {
  let cookies: CookieJar;
  try {
    cookies = await deps.getCookies(KITE_WEB_ORIGIN);
  } catch {
    return { ok: false, message: 'Could not read the browser session on this phone.' };
  }
  const session = pickSession(cookies);
  if (!session) return { ok: false, notSignedIn: true, message: 'Not signed in yet.' };

  const state = await deps.connect(session.enctoken, session.userId);
  if (state.status !== 'VALID') {
    return { ok: false, message: state.message ?? 'Zerodha did not accept the session.' };
  }
  await deps.clearCookies().catch(() => {});
  return { ok: true, message: 'Signed in. The login session was removed from the in-app browser.' };
}
