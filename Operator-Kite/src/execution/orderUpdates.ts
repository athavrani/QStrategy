import { kiteFeedSocket } from '../services/kite/KiteFeedSocket';
import { orderRepository, type OrderRepository } from '../services/OrderRepository';
import { normalizeOrder } from './KiteOrderClient';
import { positionManager } from './PositionManager';

/** Tags the app puts on its own orders (entry, stop-loss, exit, manual test). */
const OWN_TAG = /^QS[PSXM][A-Za-z0-9]+$/;

export interface OrderUpdateDeps {
  repo?: Pick<OrderRepository, 'upsert'>;
  reconcile?: () => Promise<unknown>;
}

/** Stores an order postback from the Kite WebSocket and lets the position manager react to it straight away. */
export async function applyOrderPostback(data: unknown, deps: OrderUpdateDeps = {}): Promise<boolean> {
  const order = normalizeOrder(data);
  if (!order.orderId) return false;
  const repo = deps.repo ?? orderRepository;
  await repo.upsert('LIVE', order, { source: order.correlationId && OWN_TAG.test(order.correlationId) ? 'APP' : 'KITE' });
  (deps.reconcile ?? (() => positionManager.reconcile()))().catch(() => {});
  return true;
}

/** Listens for order postbacks on the live feed; returns the function that stops listening. */
export function watchOrderPostbacks(): () => void {
  return kiteFeedSocket.addOrderListener((data) => {
    applyOrderPostback(data).catch(() => {});
  });
}
