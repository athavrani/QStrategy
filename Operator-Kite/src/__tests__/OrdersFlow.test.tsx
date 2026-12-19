import React from 'react';
import renderer, { act } from 'react-test-renderer';
import { Alert, Text } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { OrdersScreen } from '../screens/OrdersScreen';
import { useOrdersStore } from '../store/useOrdersStore';
import { orderKey, orderRepository } from '../services/OrderRepository';
import { normalizeOrder } from '../execution/KiteOrderClient';
import { defaultExecutionSettings, saveExecutionSettings } from '../execution/executionSettings';
import { positionManager } from '../execution/PositionManager';
import { useLiveArm } from '../execution/liveArm';
import { kiteVault, type KiteSession } from '../services/kite/KiteCredentialVault';
import { kiteInstruments } from '../services/kite/KiteInstrumentService';
import { kiteAuth } from '../services/kite/KiteAuthService';
import { formatDateKeyIST } from '../constants/nseHolidays';
import { dbManager } from '../db/database';

const FAKE_SESSION: KiteSession = { mode: 'ENCTOKEN', enctoken: 'FAKE-enc-token-0123456789', userId: 'AB1234', savedAt: Date.now() };
const KITE_REST = 'https://kite.zerodha.com/oms';
// A fake NSE equity, so the live test order can look up its trading symbol.
const FAKE_EQUITY = { token: 738561, tradingSymbol: 'RELIANCE', exchange: 'NSE', type: 'EQ' };
// Friday 11:00 IST, inside order hours and before the 15:30 IST arm expiry.
const MARKET_HOURS = new Date('2026-10-23T05:30:00Z');

let mockSession: KiteSession | null = FAKE_SESSION;
const fetchMock = jest.fn();

/** A Kite order as the order book returns it. */
const row = (over: any = {}) => ({
  order_id: 'A1',
  tag: 'QSa1',
  status: 'OPEN',
  transaction_type: 'BUY',
  exchange: 'NSE',
  product: 'MIS',
  order_type: 'LIMIT',
  validity: 'DAY',
  instrument_token: 341249,
  tradingsymbol: 'HDFCBANK',
  quantity: 5,
  price: 1500,
  trigger_price: 0,
  filled_quantity: 0,
  pending_quantity: 5,
  average_price: 0,
  order_timestamp: '2026-10-23 10:00:00',
  ...over,
});

const ok = (data: any) => ({ ok: true, status: 200, json: async () => ({ status: 'success', data }), text: async () => '' });
const fail = (status: number, message: string, errorType: string) => ({
  ok: false,
  status,
  json: async () => ({ status: 'error', message, error_type: errorType }),
  text: async () => '',
});

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};

const textOf = (n: renderer.ReactTestInstance) => {
  const c = n.props.children;
  return Array.isArray(c) ? c.join('') : String(c ?? '');
};
const allText = (tree: renderer.ReactTestRenderer) => tree.root.findAllByType(Text).map(textOf).join(' | ');

const mounted: renderer.ReactTestRenderer[] = [];

afterEach(() => {
  mounted.splice(0).forEach((t) => {
    try {
      t.unmount();
    } catch {
      // Already unmounted by the test
    }
  });
  jest.restoreAllMocks();
  jest.useRealTimers();
});

beforeEach(async () => {
  // The in-memory test driver keeps rows between tests; start each one empty.
  ((await dbManager.getDatabase()) as any).tables?.clear();
  await AsyncStorage.clear();
  fetchMock.mockReset();
  (global as any).fetch = fetchMock;
  mockSession = FAKE_SESSION;
  jest.spyOn(kiteVault, 'getSession').mockImplementation(async () => mockSession);
  jest.spyOn(kiteAuth, 'reportTokenRejected').mockImplementation(() => {});
  useLiveArm.getState().disarm();
  useOrdersStore.setState({ liveOrders: [], paperOrders: [], positions: [], positionErrors: {}, proposalErrors: {}, liveConfigured: false, syncing: false, error: null, lastSynced: null });
});

describe('OrderRepository', () => {
  test('stores orders per environment, keeps ownership on re-read, and replaces by correlation id', async () => {
    const first = normalizeOrder(row({ order_id: 'R1', tag: 'QSr1' }));
    await orderRepository.upsert('LIVE', first, { source: 'APP', strategyId: 'S1' });
    await orderRepository.upsert('LIVE', normalizeOrder(row({ order_id: 'R1', tag: 'QSr1', status: 'COMPLETE', filled_quantity: 5, pending_quantity: 0 })), {
      source: 'KITE',
    });
    await orderRepository.upsert('PAPER', normalizeOrder(row({ order_id: 'R2', tag: 'QSr2' })), { source: 'APP' });

    const live = await orderRepository.loadForDate('LIVE', formatDateKeyIST());
    const r1 = live.filter((o) => o.orderId === 'R1');
    expect(r1).toHaveLength(1);
    expect(r1[0]).toMatchObject({ status: 'COMPLETE', filledQty: 5, source: 'APP', strategyId: 'S1' });
    expect(live.some((o) => o.orderId === 'R2')).toBe(false);
    expect((await orderRepository.loadOpen('LIVE')).some((o) => o.orderId === 'R1')).toBe(false);
  });

  test('orders without a tag are keyed by their Kite order id', () => {
    expect(orderKey('LIVE', { orderId: '99', correlationId: null })).toBe('LIVE:kite-99');
  });

  test('a Kite order is mapped to the stored vocabulary: tag, exchange, product, token and IST time', () => {
    const order = normalizeOrder(row({ order_id: 'M1', tag: 'QSm1', exchange: 'NFO', product: 'NRML', order_type: 'SL', trigger_price: 140, price: 138 }));
    expect(order).toMatchObject({
      orderId: 'M1',
      correlationId: 'QSm1',
      status: 'OPEN',
      exchangeSegment: 'NFO',
      productType: 'NRML',
      orderType: 'SL',
      securityId: '341249',
      tradingSymbol: 'HDFCBANK',
      triggerPrice: 140,
      price: 138,
      remainingQuantity: 5,
      createTime: '2026-10-23T04:30:00.000Z', // 10:00 IST
    });
  });
});

describe('OrdersScreen', () => {
  async function mount(props: any = {}) {
    let tree!: renderer.ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<OrdersScreen {...props} />);
    });
    mounted.push(tree);
    await flush();
    return tree;
  }

  test('without a Zerodha token it shows the setup state and never calls Zerodha', async () => {
    mockSession = null;
    const onOpen = jest.fn();
    const tree = await mount({ onOpenSettings: onOpen });
    expect(tree.root.findByProps({ testID: 'orders-empty' })).toBeTruthy();
    expect(textOf(tree.root.findByProps({ testID: 'orders-env' }))).toBe('ZERODHA');
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => tree.root.findByProps({ testID: 'orders-open-settings' }).props.onPress());
    expect(onOpen).toHaveBeenCalled();
  });

  test('lists open and finished orders from the Zerodha order book, with the rejection reason', async () => {
    fetchMock.mockResolvedValue(
      ok([row({ order_id: 'L1', tag: 'QSl1' }), row({ order_id: 'L2', tag: 'QSl2', status: 'REJECTED', status_message: 'Insufficient funds' })])
    );
    const tree = await mount();
    const text = allText(tree);
    expect(text).toContain('LIVE ORDERS (2)');
    expect(text).toContain('Insufficient funds');
    expect(text).toContain('REJECTED');
    expect(tree.root.findAllByProps({ testID: 'cancel-L1' }).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({ testID: 'cancel-L2' })).toHaveLength(0);
  });

  test('shows a Zerodha error instead of a silent failure when the refresh fails', async () => {
    fetchMock.mockResolvedValue(fail(502, 'Upstream unavailable', 'NetworkException'));
    const tree = await mount();
    expect(textOf(tree.root.findByProps({ testID: 'orders-error' }))).toBe('Live: Upstream unavailable');
  });

  test('a rejected token is reported as expired, with what to do about it', async () => {
    fetchMock.mockResolvedValue(fail(403, 'Incorrect `api_key` or `access_token`.', 'TokenException'));
    const tree = await mount();
    expect(textOf(tree.root.findByProps({ testID: 'orders-error' }))).toBe('Token expired: paste a fresh one in Settings.');
  });

  test('cancel asks for confirmation and then cancels at Zerodha and refreshes', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    fetchMock.mockImplementation(async (_url: string, init: any) => {
      if (init.method === 'DELETE') return ok({ order_id: 'C1' });
      return ok([row({ order_id: 'C1', tag: 'QSc1', status: fetchMock.mock.calls.some((c) => c[1].method === 'DELETE') ? 'CANCELLED' : 'OPEN' })]);
    });
    const tree = await mount();

    await act(async () => tree.root.findAllByProps({ testID: 'cancel-C1' })[0].props.onPress());
    expect(alertSpy).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some((c) => c[1].method === 'DELETE')).toBe(false);

    const buttons = alertSpy.mock.calls[0][2] as any[];
    await act(async () => {
      buttons.find((b) => b.text === 'Cancel order').onPress();
    });
    await flush();
    const del = fetchMock.mock.calls.find((c) => c[1].method === 'DELETE')!;
    expect(del[0]).toBe(`${KITE_REST}/orders/regular/C1`);
    expect(useOrdersStore.getState().liveOrders[0].status).toBe('CANCELLED');
    expect(tree.root.findAllByProps({ testID: 'cancel-C1' })).toHaveLength(0);
  });

  test('an order that has not reached the exchange has no cancel button, explains why, and never calls Zerodha to cancel', async () => {
    fetchMock.mockResolvedValue(ok([row({ order_id: 'X1', tag: 'QSx1', status: 'VALIDATION PENDING' })]));
    const tree = await mount();
    expect(allText(tree)).toContain('LIVE ORDERS (1)');
    expect(tree.root.findAllByProps({ testID: 'cancel-X1' })).toHaveLength(0);
    expect(textOf(tree.root.findByProps({ testID: 'transit-X1' }))).toContain('Waiting for the exchange');
    await act(async () => {
      expect(await useOrdersStore.getState().cancel(useOrdersStore.getState().liveOrders[0])).toContain('VALIDATION PENDING');
    });
    expect(fetchMock.mock.calls.some((c) => c[1].method === 'DELETE')).toBe(false);
  });

  test('a TRIGGER PENDING stop-loss order is open and can be cancelled', async () => {
    fetchMock.mockResolvedValue(ok([row({ order_id: 'S1', tag: 'QSs1', status: 'TRIGGER PENDING', order_type: 'SL', transaction_type: 'SELL', trigger_price: 140, price: 138 })]));
    const tree = await mount();
    expect(tree.root.findAllByProps({ testID: 'cancel-S1' }).length).toBeGreaterThan(0);
    expect(allText(tree)).toContain('138 / trg 140');
  });

  test('a refused cancel shows the Zerodha reason on that order and leaves it open', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    fetchMock.mockImplementation(async (_url: string, init: any) => {
      if (init.method === 'DELETE') return fail(400, 'Order is in transit', 'OrderException');
      return ok([row({ order_id: 'T1', tag: 'QSt1', status: 'OPEN' })]);
    });
    const tree = await mount();

    await act(async () => tree.root.findAllByProps({ testID: 'cancel-T1' })[0].props.onPress());
    const buttons = alertSpy.mock.calls[0][2] as any[];
    await act(async () => {
      buttons.find((b) => b.text === 'Cancel order').onPress();
    });
    await flush();

    expect(textOf(tree.root.findByProps({ testID: 'action-error-T1' }))).toBe('Cancel failed: Order is in transit');
    expect(tree.root.findAllByProps({ testID: 'cancel-T1' }).length).toBeGreaterThan(0);
  });

  test('a live test order is validated, confirmed, placed on Zerodha with the app tag, and shown in the list', async () => {
    jest.useFakeTimers({ now: MARKET_HOURS, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.spyOn(kiteInstruments, 'getByToken').mockImplementation((t: number) => (t === FAKE_EQUITY.token ? (FAKE_EQUITY as any) : undefined));
    jest.spyOn(kiteVault, 'authenticateStrict').mockResolvedValue(true);
    jest.spyOn(positionManager, 'reconcile').mockResolvedValue({ checked: 0 });
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await saveExecutionSettings({ ...defaultExecutionSettings(), mode: 'CONFIRM' });
    useLiveArm.getState().arm();

    const placed = () => fetchMock.mock.calls.find((c) => c[1].method === 'POST');
    fetchMock.mockImplementation(async (_url: string, init: any) => {
      if (init.method === 'POST') return ok({ order_id: 'P1' });
      const tag = placed() ? /tag=([A-Za-z0-9]+)/.exec(placed()![1].body)![1] : '';
      return ok(placed() ? [row({ order_id: 'P1', tag, exchange: 'NSE', tradingsymbol: 'RELIANCE', instrument_token: FAKE_EQUITY.token, quantity: 1, price: 1400, status: 'OPEN' })] : []);
    });
    const tree = await mount();

    act(() => tree.root.findByProps({ testID: 'livetest-security' }).props.onChangeText(String(FAKE_EQUITY.token)));
    await act(async () => tree.root.findByProps({ testID: 'livetest-create' }).props.onPress());
    expect(textOf(tree.root.findByProps({ testID: 'livetest-result' }))).toContain('price above zero'); // no price entered yet
    expect(placed()).toBeUndefined();

    act(() => tree.root.findByProps({ testID: 'livetest-price' }).props.onChangeText('1400'));
    await act(async () => tree.root.findByProps({ testID: 'livetest-create' }).props.onPress());
    await flush();
    expect(textOf(tree.root.findByProps({ testID: 'livetest-result' }))).toContain('Confirm it there');
    expect(placed()).toBeUndefined(); // creating the proposal sends nothing

    const corr = useOrdersStore.getState().paperOrders[0].correlationId as string;
    await act(async () => tree.root.findByProps({ testID: `confirm-${corr}` }).props.onPress());
    await act(async () => {
      (alertSpy.mock.calls[0][2] as any[]).find((b) => b.text === 'Send live order').onPress();
    });
    await flush();

    const post = placed()!;
    expect(post[0]).toBe(`${KITE_REST}/orders/regular`);
    expect(post[1].headers.Authorization).toBe(`enctoken ${FAKE_SESSION.enctoken}`);
    const body = new URLSearchParams(post[1].body);
    expect(Object.fromEntries(body.entries())).toMatchObject({
      exchange: 'NSE',
      tradingsymbol: 'RELIANCE',
      transaction_type: 'BUY',
      quantity: '1',
      product: 'MIS',
      order_type: 'LIMIT',
      price: '1400',
      validity: 'DAY',
      tag: corr,
    });
    expect(allText(tree)).toContain('LIVE ORDERS (1)');
    expect(useOrdersStore.getState().liveOrders.some((o) => o.orderId === 'P1' && o.source === 'APP' && o.correlationId === corr)).toBe(true);
  });
});
