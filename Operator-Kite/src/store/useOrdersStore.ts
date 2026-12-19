import { create } from 'zustand';
import { kiteVault } from '../services/kite/KiteCredentialVault';
import { orderRepository, type StoredOrder } from '../services/OrderRepository';
import { liveOrderClient, isOpenOrderStatus, isCancellableStatus, isTokenFailure } from '../execution/KiteOrderClient';
import { executionService, type ConfirmResult } from '../execution/ExecutionService';
import { positionManager, type ExitResult } from '../execution/PositionManager';
import { positionRepository, type Position } from '../services/PositionRepository';
import { formatDateKeyIST } from '../constants/nseHolidays';

interface OrdersState {
  /** Live orders mirrored from the Zerodha order book. */
  liveOrders: StoredOrder[];
  /** Orders the execution layer planned, proposed or blocked; never sent to Zerodha until a proposal is confirmed. */
  paperOrders: StoredOrder[];
  /** Positions opened by the app: active ones, plus today's finished ones. */
  positions: Position[];
  /** Failure message per position, shown on that position. */
  positionErrors: Record<string, string>;
  /** A Zerodha token is saved, so the order book can be read. */
  liveConfigured: boolean;
  syncing: boolean;
  lastSynced: string | null;
  error: string | null;
  /** Failure message per proposal, so a refused confirmation is shown on that proposal. */
  proposalErrors: Record<string, string>;

  init: () => Promise<void>;
  sync: () => Promise<void>;
  cancel: (order: StoredOrder) => Promise<string | null>;
  createTestProposal: (input: { securityId: string; quantity: number; price: number }) => Promise<{ ok: true; correlationId: string } | { ok: false; error: string }>;
  exitPosition: (id: string) => Promise<ExitResult>;
  protectNow: (id: string) => Promise<void>;
  exitAll: () => Promise<{ attempted: number; failed: Array<{ id: string; symbol: string; error: string }> }>;
  confirmProposal: (correlationId: string) => Promise<ConfirmResult>;
  dismissProposal: (correlationId: string) => Promise<void>;
  clearError: () => void;
}

async function hasToken(): Promise<boolean> {
  try {
    return Boolean(await kiteVault.getSession());
  } catch {
    return false;
  }
}

export const useOrdersStore = create<OrdersState>((set, get) => ({
  liveOrders: [],
  paperOrders: [],
  positions: [],
  positionErrors: {},
  liveConfigured: false,
  syncing: false,
  lastSynced: null,
  error: null,
  proposalErrors: {},

  init: async () => {
    await executionService.expireStale();
    const today = formatDateKeyIST();
    set({
      liveConfigured: await hasToken(),
      liveOrders: await orderRepository.loadForDate('LIVE', today),
      paperOrders: await orderRepository.loadForDate('PAPER', today),
      positions: await positionRepository.loadVisible(today),
    });
  },

  sync: async () => {
    if (get().syncing) return;
    set({ syncing: true });
    let error: string | null = null;
    try {
      await executionService.expireStale();
      set({ paperOrders: await orderRepository.loadForDate('PAPER'), positions: await positionRepository.loadVisible() });

      const configured = await hasToken();
      set({ liveConfigured: configured });
      if (configured) {
        const res = await liveOrderClient.getOrders();
        if (res.ok) {
          for (const order of res.data) await orderRepository.upsert('LIVE', order, { source: 'KITE' });
        } else {
          error = isTokenFailure(res) ? 'Token expired: paste a fresh one in Settings.' : `Live: ${res.error}`;
        }
      }
      set({
        liveOrders: await orderRepository.loadForDate('LIVE'),
        error,
        lastSynced: new Date().toISOString(),
        positions: await positionRepository.loadVisible(),
      });
    } catch (err: any) {
      set({ error: err?.message || 'Could not refresh orders.' });
    } finally {
      set({ syncing: false });
    }
  },

  cancel: async (order) => {
    if (!isOpenOrderStatus(order.status)) return 'That order is no longer open.';
    if (!isCancellableStatus(order.status)) {
      return `This order has not reached the exchange yet (${order.status}). Zerodha allows cancelling once it is open.`;
    }
    const res = await liveOrderClient.cancelOrder(order.orderId);
    if (!res.ok) {
      set({ error: res.error });
      return res.error;
    }
    await get().sync();
    return null;
  },

  createTestProposal: async (input) => {
    const result = await executionService.createManualProposal(input);
    set({ paperOrders: await orderRepository.loadForDate('PAPER') });
    return result;
  },

  exitPosition: async (id) => {
    const result = await positionManager.exitPosition(id);
    set((s) => {
      const { [id]: _old, ...rest } = s.positionErrors;
      return { positionErrors: result.ok ? rest : { ...rest, [id]: result.error } };
    });
    await get().sync();
    return result;
  },

  exitAll: async () => {
    const result = await positionManager.exitAll();
    set((s) => {
      const errors = { ...s.positionErrors };
      result.failed.forEach((f) => {
        errors[f.id] = f.error;
      });
      return { positionErrors: errors };
    });
    await get().sync();
    return result;
  },

  protectNow: async (id) => {
    await positionManager.protectNow(id);
    await get().sync();
  },

  confirmProposal: async (correlationId) => {
    const result = await executionService.confirmProposal(correlationId);
    // A sent entry is picked up straight away, so its stop-loss goes in as soon as it fills.
    if (result.ok || result.uncertain) positionManager.reconcile().catch(() => {});
    set((s) => {
      const { [correlationId]: _old, ...rest } = s.proposalErrors;
      return { proposalErrors: result.ok ? rest : { ...rest, [correlationId]: result.error } };
    });
    await get().sync();
    return result;
  },

  dismissProposal: async (correlationId) => {
    await executionService.dismissProposal(correlationId);
    set({ paperOrders: await orderRepository.loadForDate('PAPER') });
  },

  clearError: () => set({ error: null }),
}));
