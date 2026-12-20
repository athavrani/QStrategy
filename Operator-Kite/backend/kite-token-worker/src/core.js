// Core of the Kite token exchange service. Plain ESM with no imports, so it runs unchanged on Cloudflare Workers, Node
// and in the app's unit tests. All I/O (KV, fetch, crypto, clock) is injected through `deps`.
//
// Flow (https://kite.trade/docs/connect/v3/user/):
//   1. The app opens   https://kite.zerodha.com/connect/login?v=3&api_key=KEY&redirect_params=st%3D<state>%26cc%3D<challenge>
//   2. After login Zerodha redirects the browser to  <this service>/callback?request_token=...&status=success&st=...&cc=...
//   3. handleCallback exchanges the request_token for an access_token using the api_secret (which never leaves this
//      service) and stores it under a one-time code for two minutes. The browser is sent back into the app with only
//      that code: the access_token itself never travels through a URL or the browser.
//   4. The app POSTs the code and its PKCE verifier to /redeem and receives the token once. Another app that
//      intercepts the deep link has the code but not the verifier, so it gets nothing.

const TOKEN_ENDPOINT = 'https://api.kite.trade/session/token';
const CODE_TTL_SECONDS = 120;
const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9_-]{43,128}$/;
const REQUEST_TOKEN_RE = /^[A-Za-z0-9]{10,64}$/;
const CODE_RE = /^[A-Za-z0-9_-]{43}$/;

const enc = new TextEncoder();

function toBase64Url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Bytes(crypto, text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

export async function sha256Hex(crypto, text) {
  return [...(await sha256Bytes(crypto, text))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Base64Url(crypto, text) {
  return toBase64Url(await sha256Bytes(crypto, text));
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function html(status, body, extra = {}) {
  return {
    status,
    headers: {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      // The inline script that opens the app is the only script allowed
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
      ...extra,
    },
    body,
  };
}

function json(status, value) {
  return { status, headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
}

function page(title, message, deepLink) {
  const link = deepLink ? `<p><a class="btn" href="${escapeHtml(deepLink)}">Return to KiteStrategy</a></p>` : '';
  const script = deepLink ? `<script>setTimeout(function(){location.href=${JSON.stringify(deepLink)};},300);</script>` : '';
  return (
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;background:#080A0F;color:#E6E8EE;margin:0;padding:32px;text-align:center}` +
    `.btn{display:inline-block;background:#10B981;color:#04110B;padding:14px 22px;border-radius:8px;text-decoration:none;font-weight:700}</style></head>` +
    `<body><h2>${escapeHtml(title)}</h2><p>${escapeHtml(message)}</p>${link}${script}</body></html>`
  );
}

const errorPage = (status, message) => html(status, page('Sign-in did not finish', message, null));

/**
 * GET /callback — Zerodha's redirect after login.
 * @param {{ query: Record<string,string>, env: {KITE_API_KEY:string, KITE_API_SECRET:string, TOKENS:any, APP_SCHEME?:string},
 *           deps: {fetch: Function, crypto: any, now?: () => number} }} input
 */
export async function handleCallback({ query, env, deps }) {
  const { request_token: requestToken, status, st, cc } = query;
  if (status !== 'success' || !REQUEST_TOKEN_RE.test(requestToken ?? '')) {
    return errorPage(400, 'Zerodha did not complete the login. Close this page and try again from the app.');
  }
  if (!STATE_RE.test(st ?? '') || !CHALLENGE_RE.test(cc ?? '')) {
    return errorPage(400, 'The sign-in link is incomplete. Start the sign-in again from the app.');
  }
  if (!env.KITE_API_KEY || !env.KITE_API_SECRET || !env.TOKENS) {
    return errorPage(500, 'The token service is not configured.');
  }

  let data;
  try {
    const checksum = await sha256Hex(deps.crypto, env.KITE_API_KEY + requestToken + env.KITE_API_SECRET);
    const res = await deps.fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'X-Kite-Version': '3', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ api_key: env.KITE_API_KEY, request_token: requestToken, checksum }).toString(),
    });
    const body = await res.json();
    if (!res.ok || body?.status !== 'success' || !body?.data?.access_token) {
      // Zerodha's own message is shown (it never contains a secret); the request token is single-use anyway
      return errorPage(502, `Zerodha refused the sign-in: ${String(body?.message ?? 'unknown reason').slice(0, 120)}`);
    }
    data = body.data;
  } catch {
    return errorPage(502, 'Could not reach Zerodha. Try again in a moment.');
  }

  const codeBytes = new Uint8Array(32);
  deps.crypto.getRandomValues(codeBytes);
  const code = toBase64Url(codeBytes);
  await env.TOKENS.put(
    `c:${code}`,
    JSON.stringify({ access_token: data.access_token, user_id: data.user_id ?? '', api_key: env.KITE_API_KEY, cc }),
    { expirationTtl: CODE_TTL_SECONDS }
  );

  const scheme = /^[a-z][a-z0-9+.-]*$/.test(env.APP_SCHEME ?? '') ? env.APP_SCHEME : 'kitestrategy';
  const deepLink = `${scheme}://kite-auth?code=${code}&state=${encodeURIComponent(st)}`;
  return html(200, page('Signed in to Zerodha', 'Returning to KiteStrategy...', deepLink));
}

/**
 * POST /redeem — the app trades the one-time code and its PKCE verifier for the token.
 * @param {{ body: any, env: {TOKENS:any}, deps: {crypto:any} }} input
 */
export async function handleRedeem({ body, env, deps }) {
  const invalid = () => json(400, { error: 'invalid_or_expired' });
  const code = body?.code;
  const verifier = body?.verifier;
  if (typeof code !== 'string' || !CODE_RE.test(code) || typeof verifier !== 'string' || !VERIFIER_RE.test(verifier)) return invalid();

  const key = `c:${code}`;
  const stored = await env.TOKENS.get(key);
  if (!stored) return invalid();
  // One use: removed before anything else can fail, so a replay or a wrong verifier cannot be retried
  await env.TOKENS.delete(key);

  let record;
  try {
    record = JSON.parse(stored);
  } catch {
    return invalid();
  }
  const challenge = await sha256Base64Url(deps.crypto, verifier);
  if (!timingSafeEqual(challenge, record.cc)) return invalid();
  return json(200, { api_key: record.api_key, access_token: record.access_token, user_id: record.user_id });
}

/** Routes a request. `request` is the minimal shape {method, pathname, query, readJson}. */
export async function route({ method, pathname, query, readJson }, env, deps) {
  if (method === 'GET' && pathname === '/callback') return handleCallback({ query, env, deps });
  if (method === 'POST' && pathname === '/redeem') {
    let body = null;
    try {
      body = await readJson();
    } catch {
      return json(400, { error: 'invalid_or_expired' });
    }
    return handleRedeem({ body, env, deps });
  }
  if (method === 'GET' && pathname === '/health') return json(200, { ok: true });
  return json(404, { error: 'not_found' });
}
