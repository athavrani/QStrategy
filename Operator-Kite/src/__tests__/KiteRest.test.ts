import { KiteRestClient, formatKiteDateTime, parseCandles, parseKiteTimestamp } from '../services/kite/KiteRestClient';
import { KiteApiError } from '../services/kite/KiteAuthService';
import type { KiteSession } from '../services/kite/KiteCredentialVault';

const SESSION: KiteSession = { mode: 'ENCTOKEN', enctoken: 'FAKE-enc-token-0123456789', userId: 'AB1234' };

const make = (response: any | Error, session: KiteSession | null = SESSION) => {
  const request = jest.fn(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  const reportTokenRejected = jest.fn();
  const client = new KiteRestClient({ auth: { request, reportTokenRejected } as any, getSession: async () => session });
  return { client, request, reportTokenRejected };
};

describe('timestamps', () => {
  it('parses Kite candle times with their offset to epoch seconds', () => {
    // 09:15 IST on 18 Dec 2026 is 03:45 UTC
    expect(parseKiteTimestamp('2026-12-18T09:15:00+0530')).toBe(Date.UTC(2026, 11, 18, 3, 45, 0) / 1000);
    expect(parseKiteTimestamp('2026-12-18T09:15:00+05:30')).toBe(Date.UTC(2026, 11, 18, 3, 45, 0) / 1000);
    expect(parseKiteTimestamp('2026-12-18 09:15:00')).toBe(Date.UTC(2026, 11, 18, 3, 45, 0) / 1000);
    expect(parseKiteTimestamp('2026-12-18T09:15:00Z')).toBeNaN();
    expect(parseKiteTimestamp('garbage')).toBeNaN();
  });

  it('formats IST date-times for the from/to parameters', () => {
    expect(formatKiteDateTime(Date.UTC(2026, 11, 18, 3, 45, 0))).toBe('2026-12-18 09:15:00');
  });
});

describe('parseCandles', () => {
  it('reads [time, o, h, l, c, volume, oi] rows and skips damaged ones', () => {
    const candles = parseCandles([
      ['2026-12-18T09:15:00+0530', 25709.6, 25716.7, 25564.15, 25588.15, 0],
      ['2026-12-18T09:16:00+0530', 1, 2, 0.5, 1.5, 100, 13667775],
      ['bad time', 1, 2, 3, 4, 5],
      ['2026-12-18T09:17:00+0530', 'x', 2, 3, 4, 5],
      [1, 2],
      'nope',
    ]);
    expect(candles).toEqual([
      { ts: Date.UTC(2026, 11, 18, 3, 45) / 1000, open: 25709.6, high: 25716.7, low: 25564.15, close: 25588.15, volume: 0, oi: 0 },
      { ts: Date.UTC(2026, 11, 18, 3, 46) / 1000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 100, oi: 13667775 },
    ]);
    expect(parseCandles(undefined)).toEqual([]);
  });
});

describe('KiteRestClient', () => {
  it('requests historical candles with the documented path and parameters', async () => {
    const { client, request } = make({ status: 'success', data: { candles: [['2026-12-18T09:15:00+0530', 1, 2, 0.5, 1.5, 10]] } });
    const from = Date.UTC(2026, 11, 18, 3, 45);
    const candles = await client.getHistorical(256265, 'minute', from, from + 5 * 60000, { oi: true });
    expect(candles).toHaveLength(1);
    expect((request.mock.calls[0] as any[])[1]).toBe(
      '/instruments/historical/256265/minute?from=2026-12-18+09:15:00&to=2026-12-18+09:20:00&oi=1'
    );
  });

  it('places an order as a form post to orders/{variety} and returns the order id', async () => {
    const { client, request } = make({ status: 'success', data: { order_id: '151220000000000' } });
    const id = await client.placeOrder({
      exchange: 'NFO',
      tradingsymbol: 'NIFTY26D2225750CE',
      transaction_type: 'BUY',
      quantity: 65,
      product: 'MIS',
      order_type: 'LIMIT',
      price: 101.5,
    });
    expect(id).toBe('151220000000000');
    const [, path, init] = request.mock.calls[0] as any[];
    expect(path).toBe('/orders/regular');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const body = new URLSearchParams(init.body);
    expect(Object.fromEntries(body)).toEqual({
      exchange: 'NFO',
      tradingsymbol: 'NIFTY26D2225750CE',
      transaction_type: 'BUY',
      quantity: '65',
      product: 'MIS',
      order_type: 'LIMIT',
      price: '101.5',
    });
  });

  it('refuses to report success when no order id comes back', async () => {
    const { client } = make({ status: 'success', data: {} });
    await expect(
      client.placeOrder({ exchange: 'NFO', tradingsymbol: 'X', transaction_type: 'SELL', quantity: 1, product: 'MIS', order_type: 'MARKET' })
    ).rejects.toThrow('no order id');
  });

  it('modifies and cancels with the order id in the path', async () => {
    const { client, request } = make({ status: 'success', data: { order_id: 'abc/1' } });
    await client.modifyOrder('regular', 'abc/1', { price: 99 });
    await client.cancelOrder('regular', 'abc/1');
    expect((request.mock.calls[0] as any[])[1]).toBe('/orders/regular/abc%2F1');
    expect((request.mock.calls[0] as any[])[2].method).toBe('PUT');
    expect((request.mock.calls[1] as any[])[2].method).toBe('DELETE');
  });

  it('reads orders, trades and positions, tolerating empty replies', async () => {
    const orders = make({ status: 'success', data: [{ order_id: '1', status: 'COMPLETE' }] });
    expect(await orders.client.getOrders()).toEqual([{ order_id: '1', status: 'COMPLETE' }]);
    expect((orders.request.mock.calls[0] as any[])[1]).toBe('/orders');

    const pos = make({ status: 'success', data: { net: [{ tradingsymbol: 'X', quantity: 65 }], day: [] } });
    expect((await pos.client.getPositions()).net).toHaveLength(1);
    expect((pos.request.mock.calls[0] as any[])[1]).toBe('/portfolio/positions');

    expect(await make({ status: 'success' }).client.getOrders()).toEqual([]);
    expect(await make({ status: 'success' }).client.getTrades()).toEqual([]);
    expect(await make({}).client.getPositions()).toEqual({ net: [], day: [] });
  });

  it('flags the connection as expired when Zerodha rejects the token', async () => {
    const { client, reportTokenRejected } = make(new KiteApiError('Invalid enctoken', 'TOKEN', 403, 'TokenException'));
    await expect(client.getOrders()).rejects.toMatchObject({ kind: 'TOKEN' });
    expect(reportTokenRejected).toHaveBeenCalledWith('Invalid enctoken');
  });

  it('does not flag expiry for other failures, and fails fast with no saved token', async () => {
    const net = make(new KiteApiError('Network error', 'NETWORK'));
    await expect(net.client.getOrders()).rejects.toMatchObject({ kind: 'NETWORK' });
    expect(net.reportTokenRejected).not.toHaveBeenCalled();

    const none = make({}, null);
    await expect(none.client.getOrders()).rejects.toMatchObject({ kind: 'TOKEN' });
    expect(none.request).not.toHaveBeenCalled();
  });
});
