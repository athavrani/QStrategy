import { webcrypto } from 'crypto';
import {
  KiteOfficialLogin,
  buildLoginUrl,
  callbackUrlFor,
  isValidApiKey,
  isValidBackendUrl,
  parseReturnLink,
  pkceChallenge,
  toBase64Url,
  PENDING_TTL_MS,
} from '../services/kite/KiteOfficialLogin';
import type { KitePendingLogin } from '../services/kite/KiteCredentialVault';

// The reference token service is plain JS; its pure core is loaded here so the app and the service are tested together.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const core: any = require('../../backend/kite-token-worker/src/core.js');

// ESM source loaded through babel-jest; `require` returns the namespace
const route = core.route ?? core.default?.route;
const sha256Base64Url = core.sha256Base64Url ?? core.default?.sha256Base64Url;

const API_KEY = 'fakeapikey123';
const BACKEND = 'https://tokens.example.test';
const FAKE_ACCESS = 'fake-access-token-value';

const memVault = (cfg: any = { apiKey: API_KEY, backendUrl: BACKEND }) => {
  let pending: KitePendingLogin | null = null;
  let config = cfg;
  return {
    getLoginConfig: jest.fn(async () => config),
    saveLoginConfig: jest.fn(async (c: any) => {
      config = c;
    }),
    getPendingLogin: jest.fn(async () => pending),
    savePendingLogin: jest.fn(async (p: KitePendingLogin) => {
      pending = p;
    }),
    clearPendingLogin: jest.fn(async () => {
      pending = null;
    }),
    peek: () => pending,
  };
};

const seq = () => {
  let n = 1;
  return (len: number) => new Uint8Array(len).map((_, i) => (n * 37 + i * 11 + (i === 0 ? n++ : 0)) & 0xff);
};

const res = (status: number, body: any) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

describe('helpers', () => {
  it('encodes base64url without padding and matches the PKCE S256 vector from RFC 7636', () => {
    expect(toBase64Url(new Uint8Array([251, 255, 254]))).toBe('-__-');
    expect(toBase64Url(new Uint8Array([1, 2]))).toBe('AQI');
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('validates the api_key and the token service address', () => {
    expect(isValidApiKey('abc12345xyz')).toBe(true);
    expect(isValidApiKey('short')).toBe(false);
    expect(isValidApiKey('has space 123456')).toBe(false);
    expect(isValidBackendUrl('https://kite-token-worker.me.workers.dev')).toBe(true);
    expect(isValidBackendUrl('https://host.example/path/x')).toBe(true);
    expect(isValidBackendUrl('http://host.example')).toBe(false);
    expect(isValidBackendUrl('https://host.example/?a=b')).toBe(false);
    expect(isValidBackendUrl('javascript:alert(1)')).toBe(false);
    expect(callbackUrlFor('https://x.example/')).toBe('https://x.example/callback');
  });

  it('builds the official login URL with the PKCE challenge inside redirect_params', () => {
    const url = new URL(buildLoginUrl(API_KEY, 'STATE_STATE_STATE_1', 'CHALLENGE'));
    expect(url.origin + url.pathname).toBe('https://kite.zerodha.com/connect/login');
    expect(url.searchParams.get('v')).toBe('3');
    expect(url.searchParams.get('api_key')).toBe(API_KEY);
    expect(url.searchParams.get('redirect_params')).toBe('st=STATE_STATE_STATE_1&cc=CHALLENGE');
  });

  it('parses return links and ignores everything else', () => {
    expect(parseReturnLink('kitestrategy://kite-auth?code=abc&state=xyz')).toEqual({ code: 'abc', state: 'xyz', error: undefined });
    expect(parseReturnLink('kitestrategy://kite-auth?error=denied')).toMatchObject({ error: 'denied' });
    expect(parseReturnLink('kitestrategy://other?code=abc')).toBeNull();
    expect(parseReturnLink('https://kite-auth/?code=a')).toMatchObject({ code: 'a' });
    expect(parseReturnLink('')).toBeNull();
  });
});

describe('KiteOfficialLogin', () => {
  let clock: number;
  beforeEach(() => {
    clock = 1_700_000_000_000;
  });

  const make = (over: any = {}) => {
    const vault = over.vault ?? memVault();
    const opened: string[] = [];
    const auth = { connectWithAccessToken: jest.fn(async () => ({ status: 'VALID', userName: 'Test' })) };
    const login = new KiteOfficialLogin({
      vault,
      auth: over.auth ?? (auth as any),
      openUrl: async (u) => {
        opened.push(u);
      },
      fetchImpl: over.fetchImpl ?? jest.fn(async () => res(200, { api_key: API_KEY, access_token: FAKE_ACCESS, user_id: 'AB1234' })),
      randomBytes: seq(),
      now: () => clock,
      ...(over.extra ?? {}),
    });
    return { login, vault, opened, auth };
  };

  const startAndReturn = async (ctx: ReturnType<typeof make>) => {
    await ctx.login.start();
    const link = new URL(ctx.opened[0]);
    const [st] = /st=([^&]+)/.exec(link.searchParams.get('redirect_params')!)!.slice(1);
    return { state: st, pending: ctx.vault.peek()! };
  };

  it('refuses to start without a valid configuration', async () => {
    const { login, opened } = make({ vault: memVault(null) });
    const s = await login.start();
    expect(s.phase).toBe('ERROR');
    expect(opened).toEqual([]);
  });

  it('opens the Zerodha login with a state and a challenge, and keeps the verifier only on the phone', async () => {
    const ctx = make();
    const s = await ctx.login.start();
    expect(s.phase).toBe('WAITING');
    const pending = ctx.vault.peek()!;
    const link = new URL(ctx.opened[0]);
    const params = new URLSearchParams(link.searchParams.get('redirect_params')!);
    expect(params.get('st')).toBe(pending.state);
    expect(params.get('cc')).toBe(pkceChallenge(pending.verifier));
    expect(ctx.opened[0]).not.toContain(pending.verifier);
    expect(pending.expiresAt).toBe(clock + PENDING_TTL_MS);
    expect(pending.state.length).toBeGreaterThanOrEqual(16);
    expect(pending.verifier.length).toBeGreaterThanOrEqual(43);
  });

  it('redeems the code with the verifier, connects with the access token and finishes', async () => {
    const ctx = make();
    const { state, pending } = await startAndReturn(ctx);
    const done = await ctx.login.handleUrl(`kitestrategy://kite-auth?code=CODE123&state=${state}`);
    expect(done).toBe(true);
    expect(ctx.auth.connectWithAccessToken).toHaveBeenCalledWith(API_KEY, FAKE_ACCESS);
    expect(ctx.login.getState()).toEqual({ phase: 'DONE', message: 'Signed in as Test.' });
    expect(ctx.vault.peek()).toBeNull(); // one use
    expect(pending.verifier.length).toBeGreaterThan(0);
  });

  it('sends only the code and the verifier to the token service', async () => {
    const fetchImpl = jest.fn(async () => res(200, { api_key: API_KEY, access_token: FAKE_ACCESS }));
    const ctx = make({ fetchImpl });
    const { state, pending } = await startAndReturn(ctx);
    await ctx.login.handleUrl(`kitestrategy://kite-auth?code=CODE123&state=${state}`);
    const [url, init] = fetchImpl.mock.calls[0] as any[];
    expect(url).toBe(`${BACKEND}/redeem`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ code: 'CODE123', verifier: pending.verifier });
  });

  it('ignores a link that is not a Kite sign-in return', async () => {
    const ctx = make();
    expect(await ctx.login.handleUrl('kitestrategy://orders/1')).toBe(false);
    expect(ctx.login.getState().phase).toBe('IDLE');
  });

  it('rejects a returning link when no sign-in was started, or it has expired', async () => {
    const none = make();
    await none.login.handleUrl('kitestrategy://kite-auth?code=C&state=S');
    expect(none.login.getState()).toMatchObject({ phase: 'ERROR' });
    expect(none.auth.connectWithAccessToken).not.toHaveBeenCalled();

    const late = make();
    const { state } = await startAndReturn(late);
    clock += PENDING_TTL_MS + 1;
    await late.login.handleUrl(`kitestrategy://kite-auth?code=C&state=${state}`);
    expect(late.login.getState().message).toContain('no longer valid');
    expect(late.auth.connectWithAccessToken).not.toHaveBeenCalled();
  });

  it('refuses a link with the wrong state but keeps the real sign-in waiting', async () => {
    const ctx = make();
    const { state } = await startAndReturn(ctx);
    await ctx.login.handleUrl('kitestrategy://kite-auth?code=EVIL&state=WRONGWRONGWRONGWRONG');
    expect(ctx.login.getState().phase).toBe('ERROR');
    expect(ctx.auth.connectWithAccessToken).not.toHaveBeenCalled();
    expect(ctx.vault.peek()).not.toBeNull();
    await ctx.login.handleUrl(`kitestrategy://kite-auth?code=GOOD&state=${state}`);
    expect(ctx.login.getState().phase).toBe('DONE');
  });

  it('handles the same link delivered twice only once', async () => {
    const fetchImpl = jest.fn(async () => res(200, { api_key: API_KEY, access_token: FAKE_ACCESS }));
    const ctx = make({ fetchImpl });
    const { state } = await startAndReturn(ctx);
    const link = `kitestrategy://kite-auth?code=ONCE&state=${state}`;
    await ctx.login.handleUrl(link);
    await ctx.login.handleUrl(link);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(ctx.login.getState().phase).toBe('DONE');
  });

  it('reports an expired or reused code, a server error, a timeout and a bad reply', async () => {
    const cases: Array<[any, string]> = [
      [jest.fn(async () => res(400, { error: 'invalid_or_expired' })), 'expired or was already used'],
      [jest.fn(async () => res(500, {})), 'HTTP 500'],
      [jest.fn(async () => { throw new Error('offline'); }), 'Could not reach'],
      [jest.fn(async () => res(200, { api_key: API_KEY })), 'incomplete'],
    ];
    for (const [fetchImpl, expected] of cases) {
      const ctx = make({ fetchImpl });
      const { state } = await startAndReturn(ctx);
      await ctx.login.handleUrl(`kitestrategy://kite-auth?code=C&state=${state}`);
      expect(ctx.login.getState().phase).toBe('ERROR');
      expect(ctx.login.getState().message).toContain(expected);
      expect(ctx.auth.connectWithAccessToken).not.toHaveBeenCalled();
    }
  });

  it('times out a hung token service', async () => {
    const fetchImpl = jest.fn((_u: string, init: any) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' })))));
    const ctx = make({ fetchImpl, extra: { timeoutMs: 20 } });
    const { state } = await startAndReturn(ctx);
    await ctx.login.handleUrl(`kitestrategy://kite-auth?code=C&state=${state}`);
    expect(ctx.login.getState().message).toContain('did not answer in time');
  });

  it('reports a token that Zerodha rejects', async () => {
    const auth = { connectWithAccessToken: jest.fn(async () => ({ status: 'INVALID', message: 'Invalid token' })) };
    const ctx = make({ auth });
    const { state } = await startAndReturn(ctx);
    await ctx.login.handleUrl(`kitestrategy://kite-auth?code=C&state=${state}`);
    expect(ctx.login.getState()).toEqual({ phase: 'ERROR', message: 'Invalid token' });
  });

  it('saves a valid configuration and rejects an invalid one', async () => {
    const ctx = make();
    expect((await ctx.login.saveConfig({ apiKey: 'abc12345xyz', backendUrl: BACKEND })).ok).toBe(true);
    expect(ctx.vault.saveLoginConfig).toHaveBeenCalled();
    expect((await ctx.login.saveConfig({ apiKey: 'x', backendUrl: BACKEND })).ok).toBe(false);
    expect((await ctx.login.saveConfig({ apiKey: 'abc12345xyz', backendUrl: 'http://x.test' })).ok).toBe(false);
  });
});

// The app and the reference token service tested together, against a fake KV and a fake Zerodha
describe('app + token service end to end', () => {
  const kv = () => {
    const store = new Map<string, { value: string; ttl?: number }>();
    return {
      store,
      put: jest.fn(async (k: string, v: string, o?: any) => { store.set(k, { value: v, ttl: o?.expirationTtl }); }),
      get: jest.fn(async (k: string) => store.get(k)?.value ?? null),
      delete: jest.fn(async (k: string) => { store.delete(k); }),
    };
  };
  const SECRET = 'fake-api-secret-value';

  const world = (zerodhaReply: any = { ok: true, body: { status: 'success', data: { access_token: FAKE_ACCESS, user_id: 'AB1234' } } }) => {
    const TOKENS = kv();
    const env = { KITE_API_KEY: API_KEY, KITE_API_SECRET: SECRET, TOKENS, APP_SCHEME: 'kitestrategy' };
    const zerodhaCalls: any[] = [];
    const deps = {
      crypto: webcrypto,
      fetch: jest.fn(async (url: string, init: any) => {
        zerodhaCalls.push({ url, init });
        return { ok: zerodhaReply.ok, status: zerodhaReply.ok ? 200 : 403, json: async () => zerodhaReply.body };
      }),
    };
    const call = (method: string, pathname: string, query: any = {}, body?: any) =>
      route({ method, pathname, query, readJson: async () => body }, env, deps);
    return { TOKENS, env, deps, zerodhaCalls, call };
  };

  const runLogin = async (w: ReturnType<typeof world>, tamper?: (verifier: string) => string) => {
    const vault = memVault();
    const opened: string[] = [];
    let redeemResult: any;
    const login = new KiteOfficialLogin({
      vault,
      auth: { connectWithAccessToken: jest.fn(async () => ({ status: 'VALID', userName: 'Test' })) } as any,
      openUrl: async (u) => { opened.push(u); },
      fetchImpl: async (_u: string, init: any) => {
        const body = JSON.parse(init.body);
        if (tamper) body.verifier = tamper(body.verifier);
        const r = await w.call('POST', '/redeem', {}, body);
        redeemResult = { status: r.status, body: JSON.parse(r.body) };
        return { ok: r.status === 200, status: r.status, json: async () => JSON.parse(r.body) };
      },
      randomBytes: seq(),
      now: () => 1_700_000_000_000,
    });
    await login.start();
    const rp = new URLSearchParams(new URL(opened[0]).searchParams.get('redirect_params')!);
    // Zerodha redirects the browser to the service with the request_token and the redirect_params
    const cb = await w.call('GET', '/callback', { request_token: 'REQTOKEN1234567890', status: 'success', action: 'login', st: rp.get('st'), cc: rp.get('cc') });
    const deepLink = /href="(kitestrategy:\/\/[^"]+)"/.exec(cb.body)?.[1]?.replace(/&amp;/g, '&');
    return { login, cb, deepLink, vault, redeem: () => redeemResult };
  };

  it('completes: the service exchanges the request_token with the checksum, the app redeems the code once', async () => {
    const w = world();
    const r = await runLogin(w);
    expect(r.cb.status).toBe(200);
    expect(r.deepLink).toMatch(/^kitestrategy:\/\/kite-auth\?code=[A-Za-z0-9_-]{43}&state=/);
    // the deep link carries a one-time code, never the access token
    expect(r.deepLink).not.toContain(FAKE_ACCESS);
    expect(r.cb.body).not.toContain(FAKE_ACCESS);

    const sent = w.zerodhaCalls[0];
    expect(sent.url).toBe('https://api.kite.trade/session/token');
    const form = new URLSearchParams(sent.init.body);
    expect(form.get('api_key')).toBe(API_KEY);
    expect(form.get('request_token')).toBe('REQTOKEN1234567890');
    const expected = require('crypto').createHash('sha256').update(API_KEY + 'REQTOKEN1234567890' + SECRET).digest('hex');
    expect(form.get('checksum')).toBe(expected);
    expect(sent.init.body).not.toContain(SECRET);

    const [stored] = [...w.TOKENS.store.values()];
    expect(stored.ttl).toBe(120);

    await r.login.handleUrl(r.deepLink!);
    expect(r.login.getState().phase).toBe('DONE');
    expect(r.redeem().body).toEqual({ api_key: API_KEY, access_token: FAKE_ACCESS, user_id: 'AB1234' });
    expect(w.TOKENS.store.size).toBe(0);
  });

  it('a different app that intercepts the deep link cannot redeem the code without the verifier', async () => {
    const w = world();
    const r = await runLogin(w);
    const code = new URL(r.deepLink!.replace('kitestrategy://', 'https://x/')).searchParams.get('code')!;
    const wrong = await w.call('POST', '/redeem', {}, { code, verifier: 'A'.repeat(43) });
    expect(wrong.status).toBe(400);
    // a wrong guess also burns the code, so the real app cannot be raced either
    const real = await r.login.handleUrl(r.deepLink!);
    expect(real).toBe(true);
    expect(r.login.getState().phase).toBe('ERROR');
  });

  it('redeeming the same code twice fails', async () => {
    const w = world();
    const r = await runLogin(w);
    await r.login.handleUrl(r.deepLink!);
    const code = new URL(r.deepLink!.replace('kitestrategy://', 'https://x/')).searchParams.get('code')!;
    const again = await w.call('POST', '/redeem', {}, { code, verifier: r.vault.peek()?.verifier ?? 'B'.repeat(43) });
    expect(again.status).toBe(400);
  });

  it('shows Zerodha\'s refusal and stores nothing', async () => {
    const w = world({ ok: false, body: { status: 'error', message: 'Token is invalid or has expired.' } });
    const r = await runLogin(w);
    expect(r.cb.status).toBe(502);
    expect(r.cb.body).toContain('Token is invalid or has expired.');
    expect(w.TOKENS.store.size).toBe(0);
    expect(r.deepLink).toBeUndefined();
  });

  it('rejects malformed callbacks before contacting Zerodha', async () => {
    const w = world();
    const good = { request_token: 'REQTOKEN1234567890', status: 'success', st: 'S'.repeat(24), cc: 'C'.repeat(43) };
    for (const bad of [
      { ...good, status: 'error' },
      { ...good, request_token: 'short' },
      { ...good, request_token: 'abc"><script>alert(1)</script>' },
      { ...good, st: 'x' },
      { ...good, cc: 'y'.repeat(10) },
      {},
    ]) {
      expect((await w.call('GET', '/callback', bad)).status).toBe(400);
    }
    expect(w.deps.fetch).not.toHaveBeenCalled();
  });

  it('reports a missing configuration, an unreachable Zerodha, and unknown routes', async () => {
    const w = world();
    const good = { request_token: 'REQTOKEN1234567890', status: 'success', st: 'S'.repeat(24), cc: 'C'.repeat(43) };
    (w.env as any).KITE_API_SECRET = '';
    expect((await w.call('GET', '/callback', good)).status).toBe(500);
    (w.env as any).KITE_API_SECRET = SECRET;
    w.deps.fetch.mockRejectedValueOnce(new Error('down'));
    expect((await w.call('GET', '/callback', good)).status).toBe(502);
    expect((await w.call('GET', '/nope')).status).toBe(404);
    expect((await w.call('GET', '/health')).status).toBe(200);
  });

  it('validates the redeem request shape', async () => {
    const w = world();
    for (const body of [null, {}, { code: 'x', verifier: 'y' }, { code: 'A'.repeat(43) }, { code: 'A'.repeat(43), verifier: 'bad chars!'.repeat(5) }]) {
      expect((await w.call('POST', '/redeem', {}, body)).status).toBe(400);
    }
    const bad = await route({ method: 'POST', pathname: '/redeem', query: {}, readJson: async () => { throw new Error('not json'); } }, w.env, w.deps);
    expect(bad.status).toBe(400);
  });

  it('escapes anything it echoes and sets no-store / no-referrer headers', async () => {
    const w = world({ ok: false, body: { status: 'error', message: '<img src=x onerror=alert(1)>' } });
    const r = await runLogin(w);
    expect(r.cb.body).not.toContain('<img');
    expect(r.cb.headers['Cache-Control']).toBe('no-store');
    expect(r.cb.headers['Referrer-Policy']).toBe('no-referrer');
  });

  it('computes the same S256 challenge as the app', async () => {
    const v = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    expect(await sha256Base64Url(webcrypto, v)).toBe(pkceChallenge(v));
  });
});
