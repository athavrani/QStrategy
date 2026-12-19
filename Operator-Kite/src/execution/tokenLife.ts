/** Token lifetime for the readiness checks. The expiry rule itself lives with the credential vault. */
import { kiteTokenExpiryMs } from '../services/kite/KiteCredentialVault';

export { kiteTokenExpiryMs };

/** Seconds until the token saved at `savedAt` lapses; negative once it has. Null when the save time is unknown. */
export function kiteTokenSecondsLeft(savedAt: number | undefined, now: number = Date.now()): number | null {
  if (!savedAt) return null;
  return Math.floor((kiteTokenExpiryMs(savedAt) - now) / 1000);
}
