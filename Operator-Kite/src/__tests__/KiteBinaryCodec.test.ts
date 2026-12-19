import {
  decodeKiteFrame,
  buildSubscribeMessage,
  buildUnsubscribeMessage,
  buildModeMessage,
  parseKiteTextMessage,
} from '../services/kite/KiteBinaryCodec';
import { appSegmentOfToken, priceDivisorOf, isIndexToken } from '../services/kite/kiteConstants';

// Tokens carry their segment in the low byte: ...01 NSE, ...02 NFO, ...03 CDS, ...06 BCD, ...09 indices
const INFY = 408065; // NSE (low byte 0x01)
const NIFTY_OPT = (123456 << 8) | 2; // NFO
const USDINR = (777 << 8) | 3; // CDS
const NIFTY50 = 256265; // indices

const packet = (length: number, fill: (v: DataView) => void): Uint8Array => {
  const buf = new Uint8Array(length);
  fill(new DataView(buf.buffer));
  return buf;
};

const frame = (packets: Uint8Array[]): ArrayBuffer => {
  const total = 2 + packets.reduce((n, p) => n + 2 + p.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint16(0, packets.length, false);
  let at = 2;
  for (const p of packets) {
    view.setUint16(at, p.length, false);
    out.set(p, at + 2);
    at += 2 + p.length;
  }
  return out.buffer;
};

const ltpPacket = (token: number, ltpPaise: number) =>
  packet(8, (v) => {
    v.setUint32(0, token);
    v.setInt32(4, ltpPaise);
  });

const quotePacket = (token: number) =>
  packet(44, (v) => {
    v.setUint32(0, token);
    v.setInt32(4, 141295); // ltp 1412.95
    v.setUint32(8, 5); // ltq
    v.setInt32(12, 141247); // atp
    v.setUint32(16, 7360198); // volume
    v.setUint32(20, 0); // buy qty
    v.setUint32(24, 5191); // sell qty
    v.setInt32(28, 139600); // open
    v.setInt32(32, 142175); // high
    v.setInt32(36, 139555); // low
    v.setInt32(40, 138965); // close
  });

const fullPacket = (token: number) =>
  packet(184, (v) => {
    v.setUint32(0, token);
    v.setInt32(4, 12345); // 123.45
    v.setUint32(8, 75);
    v.setInt32(12, 12300);
    v.setUint32(16, 900000);
    v.setUint32(20, 1111);
    v.setUint32(24, 2222);
    v.setInt32(28, 12000);
    v.setInt32(32, 12600);
    v.setInt32(36, 11900);
    v.setInt32(40, 12100);
    v.setUint32(44, 1_700_000_000); // last trade time
    v.setUint32(48, 13667775); // oi
    v.setUint32(52, 14000000); // oi high
    v.setUint32(56, 13000000); // oi low
    v.setUint32(60, 1_700_000_005); // exchange timestamp
    for (let i = 0; i < 5; i++) {
      const bid = 64 + i * 12;
      v.setUint32(bid, 100 * (i + 1));
      v.setInt32(bid + 4, 12340 - i * 5);
      v.setUint16(bid + 8, i + 1);
      v.setUint16(bid + 10, 0xffff); // padding must be ignored
      const ask = 124 + i * 12;
      v.setUint32(ask, 200 * (i + 1));
      v.setInt32(ask + 4, 12350 + i * 5);
      v.setUint16(ask + 8, i + 10);
    }
  });

const indexQuote = (token: number, changePaise: number, withTime: boolean) =>
  packet(withTime ? 32 : 28, (v) => {
    v.setUint32(0, token);
    v.setInt32(4, 2_251_050); // ltp 22510.50
    v.setInt32(8, 2_260_000);
    v.setInt32(12, 2_240_000);
    v.setInt32(16, 2_245_000);
    v.setInt32(20, 2_238_000);
    v.setInt32(24, changePaise);
    if (withTime) v.setUint32(28, 1_700_000_100);
  });

describe('segment helpers', () => {
  it('reads the segment from the low byte and maps it to the app segment codes', () => {
    expect(appSegmentOfToken(INFY)).toBe(1);
    expect(appSegmentOfToken(NIFTY_OPT)).toBe(2);
    expect(appSegmentOfToken(NIFTY50)).toBe(0);
    expect(appSegmentOfToken((5 << 8) | 5)).toBe(8); // BFO
    expect(appSegmentOfToken((9 << 8) | 8)).toBe(108); // MCXSX has no app code
  });

  it('chooses the price divisor and recognises indices', () => {
    expect(priceDivisorOf(INFY)).toBe(100);
    expect(priceDivisorOf(USDINR)).toBe(10000000);
    expect(priceDivisorOf((1 << 8) | 6)).toBe(10000);
    expect(isIndexToken(NIFTY50)).toBe(true);
    expect(isIndexToken(INFY)).toBe(false);
  });
});

describe('decodeKiteFrame', () => {
  it('treats a 1-byte frame as a heartbeat', () => {
    const r = decodeKiteFrame(new Uint8Array([0]).buffer);
    expect(r).toEqual({ ticks: [], heartbeat: true, skipped: 0, malformed: false });
  });

  it('ignores an empty frame', () => {
    expect(decodeKiteFrame(new ArrayBuffer(0)).ticks).toEqual([]);
  });

  it('decodes an 8-byte LTP packet, dividing paise by 100', () => {
    const [t] = decodeKiteFrame(frame([ltpPacket(INFY, 141295)])).ticks;
    expect(t).toMatchObject({ token: INFY, securityId: INFY, exchangeSegment: 1, mode: 'ltp', tradable: true, ltp: 1412.95 });
    expect(t.volume).toBeUndefined();
  });

  it('decodes a 44-byte quote packet', () => {
    const [t] = decodeKiteFrame(frame([quotePacket(INFY)])).ticks;
    expect(t).toMatchObject({
      mode: 'quote',
      ltp: 1412.95,
      ltq: 5,
      atp: 1412.47,
      volume: 7360198,
      totalBuyQty: 0,
      totalSellQty: 5191,
      dayOpen: 1396,
      dayHigh: 1421.75,
      dayLow: 1395.55,
      dayClose: 1389.65,
    });
    expect(t.bids).toBeUndefined();
    expect(t.oi).toBeUndefined();
  });

  it('decodes a 184-byte full packet including OI, timestamps and market depth', () => {
    const [t] = decodeKiteFrame(frame([fullPacket(NIFTY_OPT)])).ticks;
    expect(t).toMatchObject({
      mode: 'full',
      exchangeSegment: 2,
      ltp: 123.45,
      volume: 900000,
      oi: 13667775,
      oiDayHigh: 14000000,
      oiDayLow: 13000000,
      ltt: 1_700_000_000,
      exchTs: 1_700_000_005,
    });
    expect(t.bids).toHaveLength(5);
    expect(t.offers).toHaveLength(5);
    expect(t.bids![0]).toEqual({ quantity: 100, price: 123.4, orders: 1 });
    expect(t.bids![4]).toEqual({ quantity: 500, price: 123.2, orders: 5 });
    expect(t.offers![0]).toEqual({ quantity: 200, price: 123.5, orders: 10 });
    expect(t.offers![4]).toEqual({ quantity: 1000, price: 123.7, orders: 14 });
  });

  it('decodes 28-byte index quotes and 32-byte index full packets; indices are not tradable', () => {
    const [q] = decodeKiteFrame(frame([indexQuote(NIFTY50, 1250, false)])).ticks;
    expect(q).toMatchObject({
      mode: 'quote',
      exchangeSegment: 0,
      tradable: false,
      ltp: 22510.5,
      dayHigh: 22600,
      dayLow: 22400,
      dayOpen: 22450,
      dayClose: 22380,
      change: 12.5,
    });
    expect(q.exchTs).toBeUndefined();

    const [f] = decodeKiteFrame(frame([indexQuote(NIFTY50, 1250, true)])).ticks;
    expect(f).toMatchObject({ mode: 'full', exchTs: 1_700_000_100 });
  });

  it('keeps the sign of a negative index change', () => {
    const [t] = decodeKiteFrame(frame([indexQuote(NIFTY50, -4575, false)])).ticks;
    expect(t.change).toBe(-45.75);
  });

  it('uses the currency divisor of 10^7', () => {
    const [t] = decodeKiteFrame(frame([ltpPacket(USDINR, 831_234_500)])).ticks;
    expect(t.exchangeSegment).toBe(3);
    expect(t.ltp).toBeCloseTo(83.12345, 5);
  });

  it('decodes several packets of mixed types from one frame, in order', () => {
    const r = decodeKiteFrame(frame([ltpPacket(INFY, 100), quotePacket(INFY), indexQuote(NIFTY50, 0, false), fullPacket(NIFTY_OPT)]));
    expect(r.ticks.map((t) => t.mode)).toEqual(['ltp', 'quote', 'quote', 'full']);
    expect(r.skipped).toBe(0);
    expect(r.malformed).toBe(false);
  });

  it('skips a packet of unknown length but still decodes the ones after it', () => {
    const odd = new Uint8Array(12);
    const r = decodeKiteFrame(frame([odd, ltpPacket(INFY, 500)]));
    expect(r.ticks).toHaveLength(1);
    expect(r.ticks[0].ltp).toBe(5);
    expect(r.skipped).toBe(1);
    expect(r.malformed).toBe(false);
  });

  it('flags a frame cut off in the middle of a packet and keeps what came before', () => {
    const whole = new Uint8Array(frame([ltpPacket(INFY, 100), quotePacket(INFY)]));
    const r = decodeKiteFrame(whole.slice(0, whole.length - 10).buffer);
    expect(r.ticks).toHaveLength(1);
    expect(r.malformed).toBe(true);
    expect(r.skipped).toBe(1);
  });

  it('flags a frame that announces more packets than it carries', () => {
    const f = new Uint8Array(frame([ltpPacket(INFY, 100)]));
    new DataView(f.buffer).setUint16(0, 3, false);
    const r = decodeKiteFrame(f.buffer);
    expect(r.ticks).toHaveLength(1);
    expect(r.malformed).toBe(true);
    expect(r.skipped).toBe(2);
  });

  it('does not throw on random bytes', () => {
    for (let n = 0; n < 200; n++) {
      const junk = new Uint8Array(2 + (n % 90));
      for (let i = 0; i < junk.length; i++) junk[i] = (n * 31 + i * 17) & 0xff;
      expect(() => decodeKiteFrame(junk.buffer)).not.toThrow();
    }
  });
});

describe('request and text messages', () => {
  it('builds the documented subscribe, unsubscribe and mode messages', () => {
    expect(JSON.parse(buildSubscribeMessage([408065, 884737]))).toEqual({ a: 'subscribe', v: [408065, 884737] });
    expect(JSON.parse(buildUnsubscribeMessage([408065]))).toEqual({ a: 'unsubscribe', v: [408065] });
    expect(JSON.parse(buildModeMessage('full', [408065]))).toEqual({ a: 'mode', v: ['full', [408065]] });
    expect(JSON.parse(buildModeMessage('ltp', [884737]))).toEqual({ a: 'mode', v: ['ltp', [884737]] });
  });

  it('parses order, error and broker-message frames and rejects garbage', () => {
    expect(parseKiteTextMessage('{"type":"order","data":{"order_id":"1"}}')).toEqual({ type: 'order', data: { order_id: '1' } });
    expect(parseKiteTextMessage('{"type":"error","data":"Invalid token"}')).toEqual({ type: 'error', data: 'Invalid token' });
    expect(parseKiteTextMessage('{"type":"message","data":"hello"}')).toEqual({ type: 'message', data: 'hello' });
    expect(parseKiteTextMessage('{"type":"other"}')?.type).toBe('unknown');
    expect(parseKiteTextMessage('not json')).toBeNull();
    expect(parseKiteTextMessage('5')).toBeNull();
  });
});
