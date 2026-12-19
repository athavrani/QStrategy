import {
  KiteOrderClient,
  generateCorrelationId,
  isCancellableStatus,
  isCompleteStatus,
  isDeadStatus,
  isOpenOrderStatus,
  isTokenFailure,
  normalizeOrder,
  validateOrderRequest,
  type OrderRequest,
} from '../execution/KiteOrderClient';
import { KiteApiError } from '../services/kite/KiteAuthService';

const LIMIT: OrderRequest = {
  transactionType: 'BUY',
  exchange: 'NSE',
  tradingSymbol: 'HDFCBANK',
  product: 'MIS',
  orderType: 'LIMIT',
  validity: 'DAY',
  quantity: 5,
  price: 1500.5,
};

const SELL: OrderRequest = {
  correlationId: 'QSStest',
  transactionType: 'SELL',
  exchange: 'NFO',
  tradingSymbol: 'NIFTY2610824850CE',
  product: 'MIS',
  orderType: 'SL',
  validity: 'DAY',
  quantity: 65,
  price: 155.2,
  triggerPrice: 160,
};

const bookRow = (over: any = {}) => ({
  order_id: '2610230000123',
  tag: 'QStest',
  status: 'OPEN',
  transaction_type: 'BUY',
  exchange: 'NSE',
  product: 'MIS',
  order_type: 'LIMIT',
  validity: 'DAY',
  instrument_token: 341249,
  tradingsymbol: 'HDFCBANK',
  quantity: 5,
  price: 1500.5,
  trigger_price: 0,
  filled_quantity: 0,
  pending_quantity: 5,
  average_price: 0,
  order_timestamp: '2026-10-23 10:00:00',
  exchange_update_timestamp: '2026-10-23 10:00:05',
  ...over,
});

function fakeRest(over: Record<string, any> = {}) {
  return {
    placeOrder: jest.fn(async (_p: any) => '777'),
    modifyOrder: jest.fn(async (_v: any, id: string, _c: any) => id),
    cancelOrder: jest.fn(async (_v: any, id: string) => id),
    getOrders: jest.fn(async () => [] as any[]),
    getPositions: jest.fn(async () => ({ net: [{ tradingsymbol: 'X', instrument_token: 1, exchange: 'NFO', product: 'NRML', quantity: 65 }], day: [] })),
    getTrades: jest.fn(async () => [{ trade_id: 't1' }]),
    ...over,
  } as any;
}

describe('validateOrderRequest', () => {
  test('accepts a well formed limit order', () => {
    expect(validateOrderRequest(LIMIT)).toBeNull();
    expect(validateOrderRequest({ ...LIMIT, correlationId: 'QSabc123' })).toBeNull();
  });

  test('rejects bad symbol, exchange, product, type, quantity, prices and order tags', () => {
    expect(validateOrderRequest({ ...LIMIT, tradingSymbol: 'NIFTY 24850 CE' })).toMatch(/trading symbol/i);
    expect(validateOrderRequest({ ...LIMIT, tradingSymbol: '' })).toMatch(/trading symbol/i);
    expect(validateOrderRequest({ ...LIMIT, exchange: 'NSE_EQ' as any })).toMatch(/Exchange/);
    expect(validateOrderRequest({ ...LIMIT, product: 'INTRADAY' as any })).toMatch(/Product/);
    expect(validateOrderRequest({ ...LIMIT, orderType: 'STOP_LOSS' as any })).toMatch(/Order type/);
    expect(validateOrderRequest({ ...LIMIT, quantity: 0 })).toMatch(/Quantity/);
    expect(validateOrderRequest({ ...LIMIT, quantity: 1.5 })).toMatch(/Quantity/);
    expect(validateOrderRequest({ ...LIMIT, price: undefined })).toMatch(/price/);
    expect(validateOrderRequest({ ...LIMIT, orderType: 'SL', triggerPrice: undefined })).toMatch(/trigger/);
    expect(validateOrderRequest({ ...LIMIT, orderType: 'SL-M', price: undefined, triggerPrice: undefined })).toMatch(/trigger/);
    expect(validateOrderRequest({ ...LIMIT, orderType: 'MARKET', price: 10 })).toMatch(/must not carry a price/);
    expect(validateOrderRequest({ ...LIMIT, orderType: 'MARKET', price: undefined })).toBeNull();
    expect(validateOrderRequest({ ...LIMIT, orderType: 'SL-M', price: undefined, triggerPrice: 99 })).toBeNull();
    expect(validateOrderRequest({ ...LIMIT, correlationId: 'bad-id!' })).toMatch(/tag/);
    expect(validateOrderRequest({ ...LIMIT, correlationId: 'x'.repeat(21) })).toMatch(/tag/);
  });

  test('generated correlation ids are valid Kite tags and unique', () => {
    const a = generateCorrelationId();
    const b = generateCorrelationId('QSM');
    expect(a).toMatch(/^[a-zA-Z0-9]{1,20}$/);
    expect(b).toMatch(/^QSM[a-zA-Z0-9]{1,17}$/);
    expect(a).not.toBe(generateCorrelationId());
  });
});

describe('order statuses', () => {
  test('open, cancellable, complete and dead are told apart', () => {
    expect(isOpenOrderStatus('OPEN')).toBe(true);
    expect(isOpenOrderStatus('TRIGGER PENDING')).toBe(true);
    expect(isOpenOrderStatus('COMPLETE')).toBe(false);
    expect(isOpenOrderStatus('REJECTED')).toBe(false);
    expect(isCancellableStatus('OPEN')).toBe(true);
    expect(isCancellableStatus('TRIGGER PENDING')).toBe(true);
    // Not at the exchange yet: open, but Kite will not cancel it
    expect(isCancellableStatus('PUT ORDER REQ RECEIVED')).toBe(false);
    expect(isCancellableStatus('VALIDATION PENDING')).toBe(false);
    expect(isCancellableStatus('COMPLETE')).toBe(false);
    expect(isCompleteStatus('COMPLETE')).toBe(true);
    expect(isDeadStatus('REJECTED')).toBe(true);
    expect(isDeadStatus('CANCELLED')).toBe(true);
    expect(isDeadStatus('OPEN')).toBe(false);
  });
});

describe('normalizeOrder', () => {
  test('maps Kite fields, converts IST timestamps to UTC and tolerates missing ones', () => {
    const o = normalizeOrder(bookRow({ status: 'REJECTED', status_message: 'RMS: insufficient funds' }));
    expect(o).toMatchObject({
      orderId: '2610230000123',
      correlationId: 'QStest',
      status: 'REJECTED',
      exchangeSegment: 'NSE',
      productType: 'MIS',
      securityId: '341249',
      tradingSymbol: 'HDFCBANK',
      quantity: 5,
      price: 1500.5,
      remainingQuantity: 5,
      errorMessage: 'RMS: insufficient funds',
      createTime: '2026-10-23T04:30:00.000Z',
      updateTime: '2026-10-23T04:30:05.000Z',
    });
    expect(normalizeOrder({})).toMatchObject({ orderId: '', status: 'UNKNOWN', quantity: 0, correlationId: null, securityId: '' });
  });

  test('reads the tag from a postback that only carries a tags list', () => {
    expect(normalizeOrder({ order_id: '1', tag: null, tags: ['QSXabc'] }).correlationId).toBe('QSXabc');
  });
});

describe('KiteOrderClient placing', () => {
  const sleep = jest.fn(async () => {});

  test('places a regular order with official parameters and the tag, and reports the order id', async () => {
    const rest = fakeRest();
    const client = new KiteOrderClient({ rest, sleep });
    const out = await client.placeOrder({ ...LIMIT, correlationId: 'QSabc' });

    expect(out).toEqual({ kind: 'PLACED', orderId: '777', status: 'PUT ORDER REQ RECEIVED', correlationId: 'QSabc' });
    expect(rest.placeOrder).toHaveBeenCalledWith({
      variety: 'regular',
      exchange: 'NSE',
      tradingsymbol: 'HDFCBANK',
      transaction_type: 'BUY',
      quantity: 5,
      product: 'MIS',
      order_type: 'LIMIT',
      price: 1500.5,
      trigger_price: undefined,
      validity: 'DAY',
      disclosed_quantity: undefined,
      tag: 'QSabc',
    });
  });

  test('an invalid request never reaches Zerodha', async () => {
    const rest = fakeRest();
    const out = await new KiteOrderClient({ rest }).placeOrder({ ...LIMIT, quantity: 0 });
    expect(out.kind).toBe('REJECTED');
    expect(rest.placeOrder).not.toHaveBeenCalled();
  });

  test('a client error is a definite rejection carrying Zerodha message and error type', async () => {
    const rest = fakeRest({ placeOrder: jest.fn(async () => { throw new KiteApiError('Insufficient funds', 'HTTP', 400, 'MarginException'); }) });
    const out = await new KiteOrderClient({ rest }).placeOrder(LIMIT);
    expect(out).toMatchObject({ kind: 'REJECTED', code: 'MarginException', error: 'Insufficient funds' });
  });

  test('a rejected token or a rate limit is a rejection, because nothing was processed', async () => {
    const token = fakeRest({ placeOrder: jest.fn(async () => { throw new KiteApiError('Incorrect `api_key` or `access_token`.', 'TOKEN', 403, 'TokenException'); }) });
    expect(await new KiteOrderClient({ rest: token }).placeOrder(LIMIT)).toMatchObject({ kind: 'REJECTED', code: 'TokenException' });
    const limited = fakeRest({ placeOrder: jest.fn(async () => { throw new KiteApiError('Too many requests', 'RATE_LIMIT', 429); }) });
    expect(await new KiteOrderClient({ rest: limited }).placeOrder(LIMIT)).toMatchObject({ kind: 'REJECTED' });
  });

  test('a timeout or network failure is UNKNOWN and the placement is never retried', async () => {
    const rest = fakeRest({ placeOrder: jest.fn(async () => { throw new KiteApiError('Request to Zerodha timed out', 'NETWORK'); }) });
    const out = await new KiteOrderClient({ rest }).placeOrder({ ...LIMIT, correlationId: 'QSt1' });
    expect(out).toEqual({ kind: 'UNKNOWN', error: 'Request to Zerodha timed out', correlationId: 'QSt1' });
    expect(rest.placeOrder).toHaveBeenCalledTimes(1);
  });

  test('a server error is treated as unknown rather than rejected', async () => {
    const rest = fakeRest({ placeOrder: jest.fn(async () => { throw new KiteApiError('Internal error', 'HTTP', 500, 'GeneralException'); }) });
    expect((await new KiteOrderClient({ rest }).placeOrder(LIMIT)).kind).toBe('UNKNOWN');
  });

  test('placeAndConfirm finds an order placed despite a timeout, by its tag, with no second placement', async () => {
    const rest = fakeRest({
      placeOrder: jest.fn(async () => { throw new KiteApiError('timed out', 'NETWORK'); }),
      getOrders: jest.fn(async () => [bookRow({ order_id: 'other', tag: 'QSzzz' }), bookRow({ order_id: '555', tag: 'QSt2', status: 'OPEN' })]),
    });
    const out = await new KiteOrderClient({ rest, sleep, lookupDelayMs: 0, lookupAttempts: 2 }).placeAndConfirm({ ...LIMIT, correlationId: 'QSt2' });
    expect(out).toEqual({ kind: 'PLACED', orderId: '555', status: 'OPEN', correlationId: 'QSt2' });
    expect(rest.placeOrder).toHaveBeenCalledTimes(1);
    expect(rest.getOrders).toHaveBeenCalledTimes(1);
  });

  test('placeAndConfirm stays UNKNOWN when the look-ups find nothing', async () => {
    const rest = fakeRest({ placeOrder: jest.fn(async () => { throw new Error('offline'); }) });
    const out = await new KiteOrderClient({ rest, sleep, lookupDelayMs: 0, lookupAttempts: 2 }).placeAndConfirm({ ...LIMIT, correlationId: 'QSt3' });
    expect(out.kind).toBe('UNKNOWN');
    expect(rest.getOrders).toHaveBeenCalledTimes(2);
    expect(rest.placeOrder).toHaveBeenCalledTimes(1);
  });
});

describe('KiteOrderClient gate and closing orders', () => {
  const refusing = (rest = fakeRest()) => new KiteOrderClient({ rest, gate: () => 'Not armed.', sleep: async () => {}, lookupDelayMs: 0 });

  test('a gate that refuses blocks placing and modifying before any request, with the reason', async () => {
    const rest = fakeRest();
    const client = refusing(rest);
    expect(await client.placeOrder(LIMIT)).toMatchObject({ kind: 'REJECTED', error: 'Not armed.' });
    expect(await client.placeAndConfirm(LIMIT)).toMatchObject({ kind: 'REJECTED', error: 'Not armed.' });
    expect(await client.modifyOrder('1', { orderType: 'LIMIT', validity: 'DAY', price: 1 })).toMatchObject({ ok: false, error: 'Not armed.' });
    expect(rest.placeOrder).not.toHaveBeenCalled();
    expect(rest.modifyOrder).not.toHaveBeenCalled();
  });

  test('the shared live client is gated by the arm switch and starts disarmed', async () => {
    const { liveOrderClient } = require('../execution/KiteOrderClient');
    const { useLiveArm } = require('../execution/liveArm');
    useLiveArm.getState().disarm();
    expect(await liveOrderClient.placeOrder(LIMIT)).toMatchObject({ kind: 'REJECTED', error: expect.stringContaining('not armed') });
  });

  test('a closing sell goes through even when the arm gate would refuse a new order', async () => {
    const rest = fakeRest();
    const client = refusing(rest);
    expect(await client.placeOrder({ ...SELL, transactionType: 'BUY' })).toMatchObject({ kind: 'REJECTED', error: 'Not armed.' });

    const out = await client.placeClosingOrder(SELL, 65);
    expect(out).toEqual({ kind: 'PLACED', orderId: '777', status: 'PUT ORDER REQ RECEIVED', correlationId: 'QSStest' });
    expect(rest.placeOrder).toHaveBeenCalledWith(expect.objectContaining({ transaction_type: 'SELL', order_type: 'SL', quantity: 65, trigger_price: 160, price: 155.2, tag: 'QSStest' }));
  });

  test('a closing order can never be a buy, larger than what is held, or placed with nothing held', async () => {
    const rest = fakeRest();
    const client = refusing(rest);
    expect(await client.placeClosingOrder({ ...SELL, transactionType: 'BUY' }, 65)).toMatchObject({ kind: 'REJECTED', error: 'A closing order must be a SELL.' });
    expect(await client.placeClosingOrder({ ...SELL, quantity: 66 }, 65)).toMatchObject({ kind: 'REJECTED', error: expect.stringContaining('cannot be larger') });
    expect(await client.placeClosingOrder(SELL, 0)).toMatchObject({ kind: 'REJECTED', error: 'There is nothing held to close.' });
    expect(rest.placeOrder).not.toHaveBeenCalled();
  });

  test('a timeout on a closing order is looked up by its tag, never sent twice', async () => {
    const rest = fakeRest({
      placeOrder: jest.fn(async () => { throw new KiteApiError('timed out', 'NETWORK'); }),
      getOrders: jest.fn(async () => [bookRow({ order_id: 'S2', tag: 'QSStest', status: 'TRIGGER PENDING' })]),
    });
    const out = await refusing(rest).placeClosingOrder(SELL, 65);
    expect(out).toMatchObject({ kind: 'PLACED', orderId: 'S2' });
    expect(rest.placeOrder).toHaveBeenCalledTimes(1);
  });

  test('modifying a closing order bypasses the gate but never exceeds the quantity held', async () => {
    const rest = fakeRest();
    const client = refusing(rest);
    expect(await client.modifyOrder('S1', { orderType: 'SL', validity: 'DAY', quantity: 10 })).toMatchObject({ ok: false, error: 'Not armed.' });
    expect(await client.modifyClosingOrder('S1', { orderType: 'SL', validity: 'DAY', quantity: 65, price: 155.2, triggerPrice: 160 }, 65)).toMatchObject({ ok: true });
    expect(await client.modifyClosingOrder('S1', { orderType: 'SL', validity: 'DAY', quantity: 70 }, 65)).toMatchObject({ ok: false, error: expect.stringContaining('cannot be larger') });
    expect(rest.modifyOrder).toHaveBeenCalledTimes(1);
    expect(rest.modifyOrder).toHaveBeenCalledWith('regular', 'S1', { order_type: 'SL', validity: 'DAY', quantity: 65, price: 155.2, trigger_price: 160 });
  });
});

describe('KiteOrderClient reading and cancelling', () => {
  test('cancelling is never gated, and failures are reported with their type', async () => {
    const rest = fakeRest();
    const client = new KiteOrderClient({ rest, gate: () => 'Not armed.' });
    expect(await client.cancelOrder('900')).toEqual({ ok: true, data: { orderId: '900', status: 'CANCELLED' } });
    expect(rest.cancelOrder).toHaveBeenCalledWith('regular', '900');

    rest.cancelOrder.mockRejectedValueOnce(new KiteApiError('Order already complete', 'HTTP', 400, 'OrderException'));
    expect(await client.cancelOrder('900')).toEqual({ ok: false, status: 400, error: 'Order already complete', code: 'OrderException' });
  });

  test('reads the order book, one order by tag (newest wins), positions and trades', async () => {
    const rest = fakeRest({ getOrders: jest.fn(async () => [bookRow({ order_id: '1', tag: 'QSa', status: 'REJECTED' }), bookRow({ order_id: '2', tag: 'QSa', status: 'OPEN' }), bookRow({ order_id: '3', tag: null })]) });
    const client = new KiteOrderClient({ rest });
    const book = await client.getOrders();
    expect(book.ok && book.data.map((o) => [o.orderId, o.status])).toEqual([['1', 'REJECTED'], ['2', 'OPEN'], ['3', 'OPEN']]);
    const one = await client.getOrderByCorrelationId('QSa');
    expect(one.ok && one.data?.orderId).toBe('2');
    expect(await client.getOrderByCorrelationId('QSnone')).toEqual({ ok: true, data: null });
    expect(await client.getPositions()).toMatchObject({ ok: true, data: [{ instrument_token: 1, quantity: 65 }] });
    expect(await client.getTrades()).toEqual({ ok: true, data: [{ trade_id: 't1' }] });
  });

  test('read failures are reported, and a 403 TokenException is recognised as an expired token', async () => {
    const rest = fakeRest({ getOrders: jest.fn(async () => { throw new KiteApiError('Incorrect `api_key` or `access_token`.', 'TOKEN', 403, 'TokenException'); }) });
    const res = await new KiteOrderClient({ rest }).getOrders();
    expect(res).toMatchObject({ ok: false, status: 403, code: 'TokenException' });
    expect(isTokenFailure(res as any)).toBe(true);
    expect(isTokenFailure({ status: 500, code: null })).toBe(false);
  });
});
