import * as LocalAuthentication from 'expo-local-authentication';
import { kiteVault } from '../../services/kite/KiteCredentialVault';

/**
 * Gate in front of changes to the saved Zerodha credentials. A device with no biometric hardware or enrolment is let
 * through (the same behaviour the credential screen always had); otherwise the biometric prompt must succeed.
 * Orders use kiteVault.authenticateStrict directly, which refuses such devices.
 */
export async function confirmCredentialChange(promptMessage: string): Promise<boolean> {
  try {
    const hasHardware = await LocalAuthentication.hasHardwareAsync();
    const enrolled = hasHardware && (await LocalAuthentication.isEnrolledAsync());
    if (!hasHardware || !enrolled) return true;
  } catch {
    return true;
  }
  return kiteVault.authenticateStrict(promptMessage);
}
