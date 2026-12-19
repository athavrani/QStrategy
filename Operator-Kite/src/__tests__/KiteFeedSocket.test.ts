import { KiteFeedSocket, testKiteFeedConnection, type WebSocketLike, type KiteFeedDeps } from '../services/kite/KiteFeedSocket';
import type { KiteSession, StreamerTelemetry } from '../services/kite/KiteCredentialVault';

const SESSION: KiteSession = { mode: 'ENCTOKEN', enctoken: 'FAKE-enc-token-0123456789', userId: 'AB1234' };

class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  binaryType?: string;
  onopen: any = null;
  onmessage: any = null;
  onerror: any = null;
  onclose: any = null;
  sent: any[] = [];
  closedWith: number | undefined;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closedWith = code;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(data: any) {
    this.onmessage?.({ data });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const frameOf = (packets: Uint8Array[]): ArrayBuffer => {
  const total = 2 + packets.reduce((n, p) => n + 2 + p.length, 0);
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint16(0, packets.length);
  let at = 2;
  for (const p of packets) {
    v.setUint16(at, p.length);
    out.set(p, at + 2);
    at += 2 + p.length;
  }
  return out.buffer;
};
const ltp = (token: number, paise: number) => {
  const p = new Uint8Array(8);
  const v = new DataView(p.buffer);
  v.setUint32(0, token);
  v.setInt32(4, paise);
  return p;
};
const quote = (token: number, ltpPaise: number, volume: number) => {
  const p = new Uint8Array(44);
  const v = new DataView(p.buffer);
  v.setUint32(0, token);
  v.setInt32(4, ltpPaise);
  v.setUint32(16, volume);
  return p;
};

const NIFTY_OPT = (111 << 8) | 2;
const INFY = 408065;

describe('KiteFeedSocket', () => {
  let clock: number;
  let status: StreamerTelemetry;
  let tokenCheck: jest.Mock;
  let rejected: jest.Mock;
  let session: KiteSession | null;
  let enabled: boolean;

  const make = (extra: Partial<KiteFeedDeps> = {}) =>
    new KiteFeedSocket({
      createSocket: (url) => new FakeSocket(url),
      getSession: async () => session,
      isStreamerEnabled: async () => enabled,
      checkToken: tokenCheck,
      onTokenRejected: rejected,
      telemetry: {
        updateTelemetry: (p) => {
          status = { ...status, ...p };
        },
        getTelemetry: () => ({ ...status }),
      },
      now: () => clock,
      observeAppState: false,
      ...extra,
    });

  const advance = (ms: number) => {
    clock += ms;
    jest.advanceTimersByTime(ms);
  };
  const last = () => FakeSocket.instances[FakeSocket.instances.length - 1];
  const sentOf = (s: FakeSocket, a: string) => s.sent.filter((m) => m.a === a);

  beforeEach(() => {
    jest.useFakeTimers();
    FakeSocket.instances = [];
    clock = 1_700_000_000_000;
    session = SESSION;
    enabled = true;
    status = { status: 'DISCONNECTED', lastTickTime: null, packetsReceived: 0, latencyMs: null, lastError: null };
    tokenCheck = jest.fn(async () => ({ rejected: false }));
    rejected = jest.fn();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('connecting', () => {
    it('does not open a socket without a token, or when streaming is off', async () => {
      session = null;
      const feed = make();
      await feed.start();
      expect(FakeSocket.instances).toHaveLength(0);
      expect(status.lastError).toContain('No Zerodha token');

      session = { mode: 'ENCTOKEN', enctoken: 'FAKE-enc-token-0123456789' }; // user id missing
      await feed.start();
      expect(FakeSocket.instances).toHaveLength(0);

      session = SESSION;
      enabled = false;
      await feed.start();
      expect(FakeSocket.instances).toHaveLength(0);
      expect(status.lastError).toContain('switched off');
    });

    it('connects to the web endpoint with the enctoken query, using binary frames', async () => {
      const feed = make();
      await feed.start();
      const ws = last();
      const url = new URL(ws.url);
      expect(url.origin).toBe('wss://ws.zerodha.com');
      expect(url.searchParams.get('enctoken')).toBe(SESSION.enctoken);
      expect(url.searchParams.get('user_id')).toBe('AB1234');
      expect(ws.binaryType).toBe('arraybuffer');
      expect(status.status).toBe('CONNECTING');
      ws.open();
      expect(status.status).toBe('STREAMING');
      expect(feed.isConnected()).toBe(true);
    });

    it('uses the documented endpoint for an access-token session', async () => {
      session = { mode: 'ACCESS_TOKEN', apiKey: 'fakekey', accessToken: 'faketoken' };
      await make().start();
      expect(new URL(last().url).origin).toBe('wss://ws.kite.trade');
    });

    it('never opens two sockets for one feed', async () => {
      const feed = make();
      await Promise.all([feed.start(), feed.start()]);
      await feed.start();
      expect(FakeSocket.instances).toHaveLength(1);
    });
  });

  describe('subscriptions and modes', () => {
    it('queues subscriptions made before the socket opens and sends subscribe then mode on open', async () => {
      const feed = make();
      feed.subscribeOwned('a', [
        { exchangeSegment: 'NSE_EQ', securityId: String(INFY) },
        { exchangeSegment: 'NSE_FNO', securityId: String(NIFTY_OPT), mode: 'full' },
        { exchangeSegment: 'IDX_I', securityId: '256265', mode: 'ltp' },
      ]);
      await feed.start();
      const ws = last();
      expect(ws.sent).toEqual([]);
      ws.open();
      expect(sentOf(ws, 'subscribe')).toEqual([{ a: 'subscribe', v: [INFY, NIFTY_OPT, 256265] }]);
      expect(sentOf(ws, 'mode')).toEqual(
        expect.arrayContaining([
          { a: 'mode', v: ['ltp', [256265]] },
          { a: 'mode', v: ['quote', [INFY]] },
          { a: 'mode', v: ['full', [NIFTY_OPT]] },
        ])
      );
    });

    it('subscribes straight away when already connected', async () => {
      const feed = make();
      await feed.start();
      last().open();
      feed.subscribeOwned('a', [{ exchangeSegment: 'NSE_EQ', securityId: String(INFY), mode: 'full' }]);
      expect(sentOf(last(), 'subscribe')).toEqual([{ a: 'subscribe', v: [INFY] }]);
      expect(sentOf(last(), 'mode')).toEqual([{ a: 'mode', v: ['full', [INFY]] }]);
    });

    it('lets the mode of a subscribed instrument be changed', async () => {
      const feed = make();
      await feed.start();
      last().open();
      feed.subscribeOwned('a', [{ exchangeSegment: 'NSE_EQ', securityId: String(INFY) }]);
      feed.setMode('ltp', [INFY, 999999]); // the second token is not subscribed and is ignored
      expect(last().sent[last().sent.length - 1]).toEqual({ a: 'mode', v: ['ltp', [INFY]] });
      expect(feed.getMode(INFY)).toBe('ltp');
    });

    it('keeps the most demanding mode when several owners subscribe the same instrument', async () => {
      const feed = make();
      await feed.start();
      last().open();
      feed.subscribeOwned('a', [{ exchangeSegment: 'NSE_EQ', securityId: String(INFY), mode: 'ltp' }]);
      feed.subscribeOwned('b', [{ exchangeSegment: 'NSE_EQ', securityId: String(INFY), mode: 'full' }]);
      expect(feed.getMode(INFY)).toBe('full');
      expect(sentOf(last(), 'subscribe')).toHaveLength(1);
      expect(last().sent[last().sent.length - 1]).toEqual({ a: 'mode', v: ['full', [INFY]] });
      feed.subscribeOwned('c', [{ exchangeSegment: 'NSE_EQ', securityId: String(INFY), mode: 'quote' }]);
      expect(feed.getMode(INFY)).toBe('full');
    });

    it('unsubscribes only when the last owner leaves', async () => {
      const feed = make();
      await feed.start();
      last().open();
      const inst = [{ exchangeSegment: 'NSE_EQ', securityId: String(INFY) }];
      feed.subscribeOwned('a', inst);
      feed.subscribeOwned('b', inst);
      feed.unsubscribeOwned('a', inst);
      expect(sentOf(last(), 'unsubscribe')).toEqual([]);
      expect(feed.getSubscriptionCount()).toBe(1);
      feed.unsubscribeOwned('b', inst);
      expect(sentOf(last(), 'unsubscribe')).toEqual([{ a: 'unsubscribe', v: [INFY] }]);
      expect(feed.getSubscriptionCount()).toBe(0);
    });

    it('releases everything an owner holds', async () => {
      const feed = make();
      await feed.start();
      last().open();
      feed.subscribeOwned('a', [
        { exchangeSegment: 'NSE_EQ', securityId: '1' },
        { exchangeSegment: 'NSE_EQ', securityId: '2' },
      ]);
      feed.subscribeOwned('b', [{ exchangeSegment: 'NSE_EQ', securityId: '2' }]);
      feed.releaseOwner('a');
      expect(sentOf(last(), 'unsubscribe')).toEqual([{ a: 'unsubscribe', v: [1] }]);
      expect(feed.getSubscribedTokens()).toEqual([2]);
    });

    it('rejects invalid tokens and stops at the 3000-instrument limit', async () => {
      const feed = make();
      const many = Array.from({ length: 3002 }, (_, i) => ({ exchangeSegment: 'NSE_EQ', securityId: String(i + 1) }));
      feed.subscribeOwned('a', [...many, { exchangeSegment: 'NSE_EQ', securityId: 'abc' }]);
      expect(feed.getSubscriptionCount()).toBe(3000);
      expect(status.lastError).toContain('not subscribed');
      await feed.start();
      last().open();
      // restored in chunks that stay small
      expect(sentOf(last(), 'subscribe').every((m) => m.v.length <= 500)).toBe(true);
      expect(sentOf(last(), 'subscribe').reduce((n, m) => n + m.v.length, 0)).toBe(3000);
    });
  });

  describe('market data', () => {
    it('batches ticks every 250 ms under the segment:token key and merges packets of one instrument', async () => {
      const feed = make();
      const batches: any[] = [];
      feed.addTickListener((b) => batches.push(b));
      await feed.start();
      const ws = last();
      ws.open();

      ws.receive(frameOf([quote(INFY, 141295, 5000)]));
      ws.receive(frameOf([ltp(INFY, 141300), ltp(NIFTY_OPT, 12345)]));
      expect(batches).toHaveLength(0);
      advance(250);

      expect(batches).toHaveLength(1);
      expect(Object.keys(batches[0]).sort()).toEqual([`1:${INFY}`, `2:${NIFTY_OPT}`].sort());
      // the later LTP packet updated the price but did not erase the quote's volume
      expect(batches[0][`1:${INFY}`]).toMatchObject({ ltp: 1413, volume: 5000 });
      expect(batches[0][`2:${NIFTY_OPT}`].ltp).toBe(123.45);
      expect(status.packetsReceived).toBe(3);
      expect(status.lastTickTime).not.toBeNull();
    });

    it('stops its flush timer when idle and starts it again for the next tick', async () => {
      const feed = make();
      const batches: any[] = [];
      feed.addTickListener((b) => batches.push(b));
      await feed.start();
      last().open();
      last().receive(frameOf([ltp(INFY, 100)]));
      advance(250);
      advance(250);
      expect(jest.getTimerCount()).toBeLessThanOrEqual(1); // watchdog only
      last().receive(frameOf([ltp(INFY, 200)]));
      advance(250);
      expect(batches).toHaveLength(2);
    });

    it('treats heartbeats as liveness without emitting ticks', async () => {
      const feed = make();
      const onTick = jest.fn();
      feed.addTickListener(onTick);
      await feed.start();
      last().open();
      last().receive(new Uint8Array([0]).buffer);
      advance(250);
      expect(onTick).not.toHaveBeenCalled();
    });

    it('survives damaged and unknown frames', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const feed = make();
      const batches: any[] = [];
      feed.addTickListener((b) => batches.push(b));
      await feed.start();
      last().open();
      const whole = new Uint8Array(frameOf([ltp(INFY, 100), quote(INFY, 100, 1)]));
      last().receive(whole.slice(0, whole.length - 8).buffer);
      last().receive(new Uint8Array([1, 2, 3]).buffer);
      last().receive(12345 as any);
      advance(250);
      expect(batches[0][`1:${INFY}`].ltp).toBe(1);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });

    it('accepts a typed-array view as well as an ArrayBuffer', async () => {
      const feed = make();
      const batches: any[] = [];
      feed.addTickListener((b) => batches.push(b));
      await feed.start();
      last().open();
      last().receive(new Uint8Array(frameOf([ltp(INFY, 250)])));
      advance(250);
      expect(batches[0][`1:${INFY}`].ltp).toBe(2.5);
    });

    it('does not let one failing listener stop the others', async () => {
      const feed = make();
      const ok = jest.fn();
      feed.addTickListener(() => {
        throw new Error('boom');
      });
      feed.addTickListener(ok);
      await feed.start();
      last().open();
      last().receive(frameOf([ltp(INFY, 100)]));
      advance(250);
      expect(ok).toHaveBeenCalledTimes(1);
    });

    it('delivers order postbacks and ignores text it cannot parse', async () => {
      const feed = make();
      const orders: unknown[] = [];
      feed.addOrderListener((d) => orders.push(d));
      await feed.start();
      last().open();
      last().receive('{"type":"order","data":{"order_id":"42","status":"COMPLETE"}}');
      last().receive('not json');
      last().receive('{"type":"message","data":"hello"}');
      expect(orders).toEqual([{ order_id: '42', status: 'COMPLETE' }]);
    });
  });

  describe('recovery', () => {
    it('reconnects after a drop and restores every subscription in its mode', async () => {
      const feed = make();
      feed.subscribeOwned('a', [
        { exchangeSegment: 'NSE_EQ', securityId: String(INFY), mode: 'ltp' },
        { exchangeSegment: 'NSE_FNO', securityId: String(NIFTY_OPT), mode: 'full' },
      ]);
      await feed.start();
      last().open();
      last().drop();
      expect(status.status).toBe('CONNECTING');
      expect(status.lastError).toContain('attempt 1');

      advance(15000);
      await Promise.resolve();
      await Promise.resolve();
      expect(FakeSocket.instances).toHaveLength(2);
      last().open();
      expect(sentOf(last(), 'subscribe')).toEqual([{ a: 'subscribe', v: [INFY, NIFTY_OPT] }]);
      expect(sentOf(last(), 'mode')).toEqual(
        expect.arrayContaining([
          { a: 'mode', v: ['ltp', [INFY]] },
          { a: 'mode', v: ['full', [NIFTY_OPT]] },
        ])
      );
      expect(status.status).toBe('STREAMING');
    });

    it('backs off between attempts and gives up after the limit', async () => {
      const feed = make({ maxReconnectAttempts: 3 });
      await feed.start();
      for (let i = 0; i < 4; i++) {
        last().drop(); // never opened
        await Promise.resolve();
        await Promise.resolve();
        advance(15000);
        await Promise.resolve();
        await Promise.resolve();
      }
      expect(status.status).toBe('ERROR');
      expect(status.lastError).toContain('Tap to retry');
      const count = FakeSocket.instances.length;
      advance(60000);
      expect(FakeSocket.instances).toHaveLength(count);
    });

    it('halts instead of looping when the handshake failed because the token was rejected', async () => {
      tokenCheck.mockResolvedValue({ rejected: true, reason: 'Invalid enctoken' });
      const feed = make();
      await feed.start();
      last().drop();
      await Promise.resolve();
      await Promise.resolve();
      expect(status.status).toBe('TOKEN_EXPIRED');
      expect(status.lastError).toContain('Invalid enctoken');
      expect(rejected).toHaveBeenCalledWith('Invalid enctoken');
      advance(60000);
      expect(FakeSocket.instances).toHaveLength(1);
    });

    it('retries when the handshake failed but the token is fine (network trouble)', async () => {
      const feed = make();
      await feed.start();
      last().drop();
      await Promise.resolve();
      await Promise.resolve();
      expect(tokenCheck).toHaveBeenCalledTimes(1);
      expect(status.status).toBe('CONNECTING');
      advance(15000);
      await Promise.resolve();
      await Promise.resolve();
      expect(FakeSocket.instances).toHaveLength(2);
    });

    it('halts when Zerodha sends a token error as a text frame', async () => {
      const feed = make();
      await feed.start();
      last().open();
      last().receive('{"type":"error","data":"Invalid token"}');
      expect(status.status).toBe('TOKEN_EXPIRED');
      expect(rejected).toHaveBeenCalled();
      last().drop();
      advance(60000);
      expect(FakeSocket.instances).toHaveLength(1);
    });

    it('shows other server errors without disconnecting', async () => {
      const feed = make();
      await feed.start();
      last().open();
      last().receive('{"type":"error","data":"Some other problem"}');
      expect(status.status).toBe('STREAMING');
      expect(status.lastError).toBe('Some other problem');
      expect(rejected).not.toHaveBeenCalled();
    });

    it('detects a silent socket, but heartbeats keep a quiet one alive', async () => {
      const feed = make();
      const reasons: Array<string | null> = [];
      feed.addTelemetryListener((t) => reasons.push(t.lastError));
      await feed.start();
      const ws = last();
      ws.open();
      for (let i = 0; i < 5; i++) {
        advance(10000);
        ws.receive(new Uint8Array([0]).buffer); // heartbeat only: no market data, still alive
      }
      expect(ws.readyState).toBe(1);

      advance(25000); // nothing at all
      expect(ws.readyState).toBe(3);
      expect(reasons.some((r) => r?.includes('stalled'))).toBe(true);
      advance(15000);
      await Promise.resolve();
      await Promise.resolve();
      expect(FakeSocket.instances).toHaveLength(2);
    });

    it('does not reconnect after stop()', async () => {
      const feed = make();
      await feed.start();
      last().open();
      feed.stop();
      expect(last().closedWith).toBe(1000);
      advance(60000);
      expect(FakeSocket.instances).toHaveLength(1);
      expect(status.status).toBe('DISCONNECTED');
    });

    it('retry() clears a halt and reconnects', async () => {
      tokenCheck.mockResolvedValue({ rejected: true });
      const feed = make();
      await feed.start();
      last().drop();
      await Promise.resolve();
      await Promise.resolve();
      expect(status.status).toBe('TOKEN_EXPIRED');
      tokenCheck.mockResolvedValue({ rejected: false });
      await feed.retry();
      expect(FakeSocket.instances).toHaveLength(2);
    });

    it('ignores events from a socket that has been replaced', async () => {
      const feed = make();
      await feed.start();
      const old = last();
      await feed.retry();
      const onTick = jest.fn();
      feed.addTickListener(onTick);
      old.onmessage?.({ data: frameOf([ltp(INFY, 100)]) });
      old.onclose?.();
      advance(250);
      expect(onTick).not.toHaveBeenCalled();
      expect(FakeSocket.instances).toHaveLength(2);
    });
  });

  describe('ensureAlive (background loop)', () => {
    it('does nothing for a healthy socket, with no subscriptions, or after stop', async () => {
      const feed = make();
      await feed.start();
      last().open();
      expect(feed.ensureAlive()).toBe(false); // nothing registered
      feed.subscribeOwned('a', [{ exchangeSegment: 'NSE_EQ', securityId: String(INFY) }]);
      expect(feed.ensureAlive()).toBe(false); // healthy
      feed.stop();
      expect(feed.ensureAlive()).toBe(false);
    });

    it('reopens a closed socket and replaces a silent one, at most once per repair gap', async () => {
      const feed = make();
      feed.subscribeOwned('a', [{ exchangeSegment: 'NSE_EQ', securityId: String(INFY) }]);
      await feed.start();
      last().open();

      clock += 30000; // silent
      expect(feed.ensureAlive()).toBe(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(FakeSocket.instances).toHaveLength(2);
      expect(feed.ensureAlive()).toBe(false); // inside the repair gap / connecting
    });
  });
});

describe('testKiteFeedConnection', () => {
  afterEach(() => jest.useRealTimers());

  it('reports success with the latency once the socket opens', async () => {
    const ws = new FakeSocket('x');
    const p = testKiteFeedConnection(SESSION, () => ws);
    ws.open();
    expect(await p).toMatchObject({ ok: true });
  });

  it('reports a failed handshake and a timeout', async () => {
    const bad = new FakeSocket('x');
    const p = testKiteFeedConnection(SESSION, () => bad);
    bad.onerror?.();
    expect((await p).error).toContain('Handshake failed');

    jest.useFakeTimers();
    const silent = new FakeSocket('x');
    const t = testKiteFeedConnection(SESSION, () => silent);
    jest.advanceTimersByTime(8001);
    expect((await t).error).toContain('timed out');
  });

  it('refuses an incomplete session without opening a socket', async () => {
    const create = jest.fn();
    expect((await testKiteFeedConnection({ mode: 'ENCTOKEN', enctoken: 'x' }, create)).ok).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });
});
