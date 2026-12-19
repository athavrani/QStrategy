import { PositionRepository, isActivePosition } from '../services/PositionRepository';
import { ExecutionService } from '../execution/ExecutionService';
import { defaultExecutionSettings } from '../execution/executionSettings';
import { paperCorrelationId } from '../execution/orderMapping';
import type { ExecutableSignal, ExecutionSettings } from '../execution/types';
import type { StoredOrder } from '../services/OrderRepository';
import type { BrokerOrder } from '../execution/KiteOrderClient';
import { dbManager } from '../db/database';

describe('PositionRepository', () => {
  const repo = new PositionRepository();
  const base = { strategyId: 'NIFTY_BREAKOUT_180', securityId: '55555', exchangeSegment: 'NFO', productType: 'MIS', tradingSymbol: 'NIFTY2610824850CE', requestedQty: 65 };

  beforeEach(async () => {
    ((await dbManager.getDatabase()) as any).tables?.clear();
  });

  test('creates a proposed position that is inert, remembers stop-loss and target, and merges updates', async () => {
    const p = await repo.create({ ...base, id: 'P1', slPrice: 160, targetPrice: 220 });
    expect(p).toMatchObject({ state: 'PROPOSED', filledQty: 0, slPrice: 160, targetPrice: 220, slOrderId: null });
    expect(isActivePosition(p.state)).toBe(false);
    expect(await repo.loadActive()).toHaveLength(0);
    expect(await repo.loadVisible()).toHaveLength(0);

    const sent = await repo.update('P1', { state: 'ENTRY_SENT', entryOrderId: 'E1' });
    expect(sent).toMatchObject({ state: 'ENTRY_SENT', entryOrderId: 'E1', slPrice: 160 });
    expect((await repo.loadActive()).map((x) => x.id)).toEqual(['P1']);
    expect(await repo.update('missing', { state: 'CLOSED' })).toBeNull();
  });

  test('visible positions are the active ones plus today\'s finished ones', async () => {
    await repo.create({ ...base, id: 'A', state: 'PROTECTED' });
    await repo.create({ ...base, id: 'B', state: 'CLOSED' });
    await repo.create({ ...base, id: 'C', state: 'CLOSED', tradeDate: '2026-01-01' });
    await repo.create({ ...base, id: 'D', state: 'PROPOSED' });
    const visible = (await repo.loadVisible()).map((x) => x.id).sort();
    expect(visible).toEqual(['A', 'B']);
  });

  test('stored values survive a round trip, including the Kite exchange, product and instrument token', async () => {
    await repo.create({ ...base, id: 'R' });
    await repo.update('R', { state: 'CLOSED', filledQty: 65, entryAvg: 180.5, exitAvg: 158, pnl: -1462.5, note: 'Stop-loss hit.', exitHint: 'Target hit' });
    expect(await repo.get('R')).toMatchObject({
      state: 'CLOSED', filledQty: 65, entryAvg: 180.5, exitAvg: 158, pnl: -1462.5, note: 'Stop-loss hit.', exitHint: 'Target hit', slPrice: null,
      exchangeSegment: 'NFO', productType: 'MIS', securityId: '55555', tradingSymbol: 'NIFTY2610824850CE',
    });
  });
});

describe('execution tracking of positions', () => {
  const hint = { securityId: '55555', exchangeSegment: 'NSE_FNO' as const, tradingSymbol: 'NIFTY2610824850CE', lotSize: 65, productType: 'INTRADAY' as const };
  const signal = (over: Partial<ExecutableSignal> = {}): ExecutableSignal => ({
    journalId: 'sig-breakout-1730000000000', strategyId: 'NIFTY_BREAKOUT_180', symbol: 'NIFTY 24850 CE', side: 'BUY',
    entryPrice: 180, stopLoss: 160, target: 220, timestamp: '09:31:00', hint, ...over,
  });
  const corr = paperCorrelationId('sig-breakout-1730000000000');
  const OPEN_HOURS = new Date('2026-10-23T05:30:00Z').getTime();

  function build(over: Record<string, any> = {}) {
    const rows = new Map<string, StoredOrder>();
    const repo = {
      upsert: jest.fn(async (env: string, order: BrokerOrder, meta: any = {}) => {
        const key = `${env}:${order.correlationId}`;
        rows.set(key, { ...order, id: key, env: env as any, tradeDate: '2026-10-23', source: meta.source ?? 'APP', strategyId: meta.strategyId ?? null });
      }),
      loadForDate: jest.fn(async (env: string) => [...rows.values()].filter((r) => r.env === env)),
    };
    const created: any[] = [];
    const updates: Array<[string, any]> = [];
    const positions = {
      create: jest.fn(async (p: any) => { created.push(p); return p; }),
      update: jest.fn(async (id: string, patch: any) => { updates.push([id, patch]); return created.find((c) => c.id === id) ? { ...patch } : null; }),
    };
    const settings: ExecutionSettings = { ...defaultExecutionSettings(), mode: 'CONFIRM' };
    settings.strategies.NIFTY_BREAKOUT_180.enabled = true;
    const liveClient = { placeAndConfirm: jest.fn(async (r: any) => ({ kind: 'PLACED' as const, orderId: 'L1', status: 'PUT ORDER REQ RECEIVED', correlationId: r.correlationId })) };
    const svc = new ExecutionService({
      repo: repo as any, positions: positions as any, liveClient: liveClient as any, loadSettings: async () => settings,
      now: () => new Date(OPEN_HOURS), isTradingDay: () => true, isArmed: () => true, authenticate: async () => true, notify: jest.fn(),
      ...over,
    });
    return { svc, positions, created, updates, liveClient };
  }

  test('a proposal remembers the signal\'s stop-loss and target in Zerodha vocabulary, inert until sent', async () => {
    const { svc, created } = build();
    await svc.onSignal(signal());
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ id: corr, strategyId: 'NIFTY_BREAKOUT_180', securityId: '55555', exchangeSegment: 'NFO', productType: 'MIS', tradingSymbol: 'NIFTY2610824850CE', requestedQty: 65, slPrice: 160, targetPrice: 220 });
    expect(created[0].state).toBeUndefined(); // starts as PROPOSED
  });

  test('confirming marks the position as having an entry out, with its order id', async () => {
    const { svc, updates } = build();
    await svc.onSignal(signal());
    await svc.confirmProposal(corr);
    expect(updates).toContainEqual([corr, { state: 'ENTRY_SENT', entryOrderId: 'L1', requestedQty: 65 }]);
  });

  test('an uncertain send is tracked too, because it may be live and fill', async () => {
    const { svc, updates } = build({
      liveClient: { placeAndConfirm: jest.fn(async (r: any) => ({ kind: 'UNKNOWN', error: 'timeout', correlationId: r.correlationId })) },
    });
    await svc.onSignal(signal());
    expect(await svc.confirmProposal(corr)).toMatchObject({ ok: false, uncertain: true });
    expect(updates).toContainEqual([corr, { state: 'ENTRY_SENT', entryOrderId: null, requestedQty: 65 }]);
  });

  test('a rejected send does not create or advance a position', async () => {
    const { svc, updates } = build({
      liveClient: { placeAndConfirm: jest.fn(async (r: any) => ({ kind: 'REJECTED', error: 'No funds', code: null, correlationId: r.correlationId })) },
    });
    await svc.onSignal(signal());
    await svc.confirmProposal(corr);
    expect(updates.filter(([, p]) => p.state === 'ENTRY_SENT')).toHaveLength(0);
  });

  test('a proposal that predates tracking gets a position when it is sent, so it is still watched', async () => {
    const { svc, positions, created } = build();
    await svc.onSignal(signal());
    created.length = 0; // simulate no remembered row
    positions.update.mockResolvedValueOnce(null as any);
    await svc.confirmProposal(corr);
    const made = created.find((c) => c.id === corr);
    expect(made).toMatchObject({ state: 'ENTRY_SENT', requestedQty: 65, exchangeSegment: 'NFO', productType: 'MIS', tradingSymbol: 'NIFTY2610824850CE' });
    expect(made.slPrice).toBeUndefined(); // no remembered stop-loss price; the manager will flag it as unprotected
  });

  test('a failing position store never blocks the order from being sent', async () => {
    const { svc, liveClient } = build({
      positions: { create: jest.fn(async () => { throw new Error('db'); }), update: jest.fn(async () => { throw new Error('db'); }) },
    });
    expect((await svc.onSignal(signal())).kind).toBe('PROPOSED');
    expect(await svc.confirmProposal(corr)).toMatchObject({ ok: true });
    expect(liveClient.placeAndConfirm).toHaveBeenCalledTimes(1);
  });
});
