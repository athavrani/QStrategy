import {
  KiteAuthService,
  KiteApiError,
  buildAuthHeaders,
  buildWsUrl,
  classifyKiteFailure,
  endpointsFor,
  isSessionComplete,
} from '../services/kite/KiteAuthService';
import {
  isLikelyExpired,
  isPlausibleUserId,
  kiteTokenExpiryMs,
  kiteVault,
  parseConnectionInput,
  type KiteSession,
} from '../services/kite/KiteCredentialVault';

// Obviously fake values: no real token appears anywhere in the tests.
const FAKE_ENC = 'FAKE/enc+token==ABCDEFGHIJKLMNOP';
const FAKE_URL =
  'wss://ws.zerodha.com/?api_key=kitefront&user_id=ab1234&enctoken=FAKE%2Fenc%2Btoken%3D%3DABCDEFGHIJKLMNOP&uid=1&user-agent=kite3-web&version=3.0.0';

const res = (status: number, body: any) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const memoryVault = (initial: KiteSession | null = null, provider: { url: string; secret: string } | null = null) => {
  let session = initial;
  return {
    getSession: jest.fn(async () => session),
    saveSession: jest.fn(async (s: KiteSession) => {
      session = { ...s, savedAt: s.savedAt ?? 1 };
      return session;
    }),
    clearSession: jest.fn(async () => {
      session = null;
    }),
    getProvider: jest.fn(async () => provider),
  };
};

describe('connection input parsing', () => {
  it('takes a bare token and strips whitespace', () => {
    expect(parseConnectionInput('  FAKE/enc+token==ABC \n')).toEqual({ enctoken: 'FAKE/enc+token==ABC' });
  });

  it('accepts the Authorization header form', () => {
    expect(parseConnectionInput('enctoken FAKE/enc+token==ABC').enctoken).toBe('FAKE/enc+token==ABC');
  });

  it('extracts and URL-decodes the token and user id from a pasted WebSocket URL', () => {
    expect(parseConnectionInput(FAKE_URL)).toEqual({ enctoken: FAKE_ENC, userId: 'ab1234' });
  });

  it('checks the shape of user ids', () => {
    expect(isPlausibleUserId('AB1234')).toBe(true);
    expect(isPlausibleUserId('ab1234')).toBe(true);
    expect(isPlausibleUserId('AB1234&x=1')).toBe(false);
    expect(isPlausibleUserId('')).toBe(false);
  });
});

describe('token expiry (first 06:00 IST after the token was saved)', () => {
  const ist = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h, m) - 5.5 * 3600 * 1000;
  it('lapses at 06:00 IST the day after a daytime save', () => {
    const saved = ist(10, 10);
    expect(isLikelyExpired(saved, ist(11, 5, 59))).toBe(false);
    expect(isLikelyExpired(saved, ist(11, 6, 0))).toBe(true);
    expect(isLikelyExpired(undefined, ist(20, 0))).toBe(false);
  });

  it('lapses at 06:00 IST the same day when saved before 06:00', () => {
    const saved = ist(10, 3);
    expect(kiteTokenExpiryMs(saved)).toBe(ist(10, 6));
    expect(isLikelyExpired(saved, ist(10, 5, 59))).toBe(false);
    expect(isLikelyExpired(saved, ist(10, 6, 0))).toBe(true);
  });

  it('treats exactly 06:00 as the start of the next window', () => {
    expect(kiteTokenExpiryMs(ist(10, 6))).toBe(ist(11, 6));
  });
});

describe('headers, endpoints and WebSocket URLs', () => {
  const enc: KiteSession = { mode: 'ENCTOKEN', enctoken: FAKE_ENC, userId: 'AB1234' };
  const acc: KiteSession = { mode: 'ACCESS_TOKEN', apiKey: 'fakekey', accessToken: 'fake token/1' };

  it('ENCTOKEN follows the reference app: web OMS base, `enctoken` header, kitefront WebSocket URL', () => {
    expect(endpointsFor('ENCTOKEN').rest).toBe('https://kite.zerodha.com/oms');
    expect(buildAuthHeaders(enc)).toEqual({ Authorization: `enctoken ${FAKE_ENC}` });
    const url = new URL(buildWsUrl(enc, 1702354684946));
    expect(url.origin).toBe('wss://ws.zerodha.com');
    expect(url.searchParams.get('api_key')).toBe('kitefront');
    expect(url.searchParams.get('user_id')).toBe('AB1234');
    expect(url.searchParams.get('enctoken')).toBe(FAKE_ENC);
    expect(url.searchParams.get('uid')).toBe('1702354684946');
    expect(url.searchParams.get('user-agent')).toBe('kite3-web');
    expect(url.searchParams.get('version')).toBe('3.0.0');
  });

  it('ACCESS_TOKEN uses the documented host, header and query parameters', () => {
    expect(endpointsFor('ACCESS_TOKEN').rest).toBe('https://api.kite.trade');
    expect(buildAuthHeaders(acc)).toEqual({ 'X-Kite-Version': '3', Authorization: 'token fakekey:fake token/1' });
    const url = new URL(buildWsUrl(acc));
    expect(url.origin).toBe('wss://ws.kite.trade');
    expect(url.searchParams.get('api_key')).toBe('fakekey');
    expect(url.searchParams.get('access_token')).toBe('fake token/1');
  });

  it('knows when a session can open a WebSocket', () => {
    expect(isSessionComplete(enc)).toBe(true);
    expect(isSessionComplete({ mode: 'ENCTOKEN', enctoken: FAKE_ENC })).toBe(false); // user id missing
    expect(isSessionComplete(acc)).toBe(true);
    expect(isSessionComplete(null)).toBe(false);
  });

  it('classifies failures', () => {
    expect(classifyKiteFailure(403)).toBe('TOKEN');
    expect(classifyKiteFailure(400, 'TokenException')).toBe('TOKEN');
    expect(classifyKiteFailure(429)).toBe('RATE_LIMIT');
    expect(classifyKiteFailure(400, 'PermissionException')).toBe('PERMISSION');
    expect(classifyKiteFailure(500)).toBe('HTTP');
  });
});

describe('KiteAuthService', () => {
  const profile = { status: 'success', data: { user_id: 'AB1234', user_shortname: 'Test' } };

  it('is unconfigured with no saved token', async () => {
    const svc = new KiteAuthService({ vault: memoryVault(), fetchImpl: jest.fn() });
    expect((await svc.validate()).status).toBe('UNCONFIGURED');
  });

  it('validates an enctoken against the web profile endpoint and learns the user id', async () => {
    const vault = memoryVault();
    const fetchImpl = jest.fn(async () => res(200, profile));
    const svc = new KiteAuthService({ vault, fetchImpl });
    const seen: string[] = [];
    svc.subscribe((s) => seen.push(s.status));

    const state = await svc.connectWithEnctoken(FAKE_ENC);

    expect(state).toMatchObject({ status: 'VALID', mode: 'ENCTOKEN', userId: 'AB1234', userName: 'Test' });
    expect(seen).toContain('VALIDATING');
    const [url, init] = fetchImpl.mock.calls[0] as any[];
    expect(url).toBe('https://kite.zerodha.com/oms/user/profile');
    expect(init.headers.Authorization).toBe(`enctoken ${FAKE_ENC}`);
    expect(vault.saveSession).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'ENCTOKEN', userId: 'AB1234' }));
  });

  it('validates an official access token against api.kite.trade', async () => {
    const fetchImpl = jest.fn(async () => res(200, profile));
    const svc = new KiteAuthService({ vault: memoryVault(), fetchImpl });
    const state = await svc.connectWithAccessToken('fakekey', 'faketoken');
    expect(state.status).toBe('VALID');
    const [url, init] = fetchImpl.mock.calls[0] as any[];
    expect(url).toBe('https://api.kite.trade/user/profile');
    expect(init.headers).toMatchObject({ 'X-Kite-Version': '3', Authorization: 'token fakekey:faketoken' });
  });

  it('reports an expired token on 403 and says how to fix it', async () => {
    const fetchImpl = jest.fn(async () => res(403, { status: 'error', message: 'Invalid enctoken', error_type: 'TokenException' }));
    const svc = new KiteAuthService({ vault: memoryVault(), fetchImpl });
    const state = await svc.connectWithEnctoken(FAKE_ENC, 'AB1234');
    expect(state.status).toBe('EXPIRED');
    expect(state.message).toContain('06:00 IST');
  });

  it('separates a network failure from a bad token', async () => {
    const svc = new KiteAuthService({
      vault: memoryVault(),
      fetchImpl: jest.fn(async () => {
        throw new Error('Network request failed');
      }),
    });
    const state = await svc.connectWithEnctoken(FAKE_ENC, 'AB1234');
    expect(state.status).toBe('UNREACHABLE');
    expect(state.message).toContain('Network error');
  });

  it('treats rate limiting as unreachable, not as a bad token', async () => {
    const svc = new KiteAuthService({ vault: memoryVault(), fetchImpl: jest.fn(async () => res(429, { status: 'error', message: 'Too many requests' })) });
    expect((await svc.connectWithEnctoken(FAKE_ENC, 'AB1234')).status).toBe('UNREACHABLE');
  });

  it('rejects input that cannot be a token or user id before any request is made', async () => {
    const fetchImpl = jest.fn();
    const svc = new KiteAuthService({ vault: memoryVault(), fetchImpl });
    expect((await svc.connectWithEnctoken('abc')).status).toBe('INVALID');
    expect((await svc.connectWithEnctoken(FAKE_ENC, 'bad id!')).message).toContain('User id');
    expect((await svc.connectWithAccessToken('', 'x')).status).toBe('INVALID');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('times out a hung request', async () => {
    const fetchImpl = jest.fn((_u: string, init: any) => new Promise((_r, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('x'), { name: 'AbortError' })))));
    const svc = new KiteAuthService({ vault: memoryVault(), fetchImpl: fetchImpl as any, timeoutMs: 20 });
    const state = await svc.connectWithEnctoken(FAKE_ENC, 'AB1234');
    expect(state.status).toBe('UNREACHABLE');
    expect(state.message).toContain('timed out');
  });

  it('marks the token expired when the socket reports a rejection', () => {
    const svc = new KiteAuthService({ vault: memoryVault(), fetchImpl: jest.fn() });
    svc.reportTokenRejected();
    expect(svc.getState().status).toBe('EXPIRED');
  });

  it('removes the token on disconnect', async () => {
    const vault = memoryVault({ mode: 'ENCTOKEN', enctoken: FAKE_ENC, userId: 'AB1234' });
    const svc = new KiteAuthService({ vault, fetchImpl: jest.fn() });
    await svc.disconnect();
    expect(vault.clearSession).toHaveBeenCalled();
    expect(svc.getState().status).toBe('UNCONFIGURED');
  });

  describe('token service under the user\'s control', () => {
    const provider = { url: 'https://tokens.example.test/kite', secret: 'fake-bearer' };

    it('fetches an enctoken with the bearer secret and validates it', async () => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(res(200, { enctoken: FAKE_ENC, user_id: 'AB1234' }))
        .mockResolvedValueOnce(res(200, profile));
      const svc = new KiteAuthService({ vault: memoryVault(null, provider), fetchImpl });
      const state = await svc.refreshFromProvider();
      expect(state.status).toBe('VALID');
      expect(fetchImpl.mock.calls[0][0]).toBe(provider.url);
      expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer fake-bearer');
    });

    it('accepts an access-token reply nested under data', async () => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(res(200, { data: { api_key: 'fakekey', access_token: 'faketoken' } }))
        .mockResolvedValueOnce(res(200, profile));
      const svc = new KiteAuthService({ vault: memoryVault(null, provider), fetchImpl });
      expect((await svc.refreshFromProvider()).mode).toBe('ACCESS_TOKEN');
    });

    it('refuses a non-HTTPS service, an empty config and a reply with no token', async () => {
      const fetchImpl = jest.fn(async () => res(200, { hello: 'world' }));
      expect((await new KiteAuthService({ vault: memoryVault(), fetchImpl }).refreshFromProvider()).status).toBe('UNCONFIGURED');
      expect(
        (await new KiteAuthService({ vault: memoryVault(null, { url: 'http://x.test', secret: '' }), fetchImpl }).refreshFromProvider()).message
      ).toContain('https://');
      expect(fetchImpl).not.toHaveBeenCalled();
      expect((await new KiteAuthService({ vault: memoryVault(null, provider), fetchImpl }).refreshFromProvider()).message).toContain('no enctoken');
    });

    it('reports the service as unreachable on an HTTP error', async () => {
      const svc = new KiteAuthService({ vault: memoryVault(null, provider), fetchImpl: jest.fn(async () => res(500, {})) });
      const state = await svc.refreshFromProvider();
      expect(state.status).toBe('UNREACHABLE');
      expect(state.message).toContain('500');
    });
  });
});

describe('KiteApiError', () => {
  it('carries its kind and status', () => {
    const e = new KiteApiError('nope', 'TOKEN', 403, 'TokenException');
    expect(e).toMatchObject({ kind: 'TOKEN', status: 403, errorType: 'TokenException', name: 'KiteApiError' });
  });
});

describe('credential vault', () => {
  it('stores nothing outside SecureStore and removes empty values', async () => {
    await kiteVault.clearSession();
    expect(await kiteVault.getSession()).toBeNull();
    const saved = await kiteVault.saveSession({ mode: 'ENCTOKEN', enctoken: ' FAKE token \n', userId: 'ab1234' });
    expect(saved).toMatchObject({ mode: 'ENCTOKEN', enctoken: 'FAKEtoken', userId: 'AB1234' });
    expect(saved.apiKey).toBeUndefined();
    await kiteVault.clearSession();
  });
});
