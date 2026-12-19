/**
 * Fixed safety limits for live Zerodha orders.
 *
 * Placing or modifying a live order is refused by the order client itself unless live trading has been armed for the
 * day (see execution/liveArm.ts). Cancelling is never gated, because it only reduces exposure. Zerodha has no
 * sandbox, so every order that is sent is a real order.
 */

/** A proposed order can only be confirmed for this long after the signal, because its price goes stale. */
export const PROPOSAL_TTL_MS = 120_000;

/**
 * Hard cap on lots per live order while live trading is new. It overrides the per-strategy lots setting
 * and should only be raised after the full entry-to-exit cycle has been checked against the Kite order book.
 */
export const LIVE_MAX_LOTS = 1;

/**
 * The manual test order is a deliberately tiny live order for checking the whole path end to end.
 * It uses the same confirm, arm and biometric checks as a signal order, and is capped in size.
 */
export const MANUAL_TEST_ID = 'MANUAL_TEST';
export const MANUAL_TEST_MAX_QTY = 10;
export const MANUAL_TEST_MAX_VALUE = 5000;

/**
 * A stop-loss is placed as a stop-loss limit order (SL), because exchanges do not accept stop-loss market orders on
 * options. Its limit price sits this percentage below the trigger so it still fills when the price moves fast.
 */
export const SL_LIMIT_BUFFER_PCT = 3;

/** How long to wait for an order of unknown outcome to show up in the Kite order book before sending a replacement. */
export const PROTECT_RETRY_MS = 60_000;
