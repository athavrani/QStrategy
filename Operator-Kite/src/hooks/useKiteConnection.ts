import { useEffect, useState } from 'react';
import { kiteAuth, type KiteAuthState } from '../services/kite/KiteAuthService';
import { kiteFeedSocket } from '../services/kite/KiteFeedSocket';
import { kiteVault, type StreamerTelemetry } from '../services/kite/KiteCredentialVault';

export interface KiteConnection {
  auth: KiteAuthState;
  feed: StreamerTelemetry;
}

let startupCheckDone = false;

/** After a restart the saved token is unconfirmed; check it once so the UI does not claim that no token exists. */
function checkSavedTokenOnce(): void {
  if (startupCheckDone) return;
  startupCheckDone = true;
  kiteVault
    .getSession()
    .then((session) => (session && kiteAuth.getState().status === 'UNCONFIGURED' ? kiteAuth.validate(session) : undefined))
    .catch(() => {});
}

/** Test hook: lets a suite run the one-time startup check again. */
export function resetKiteStartupCheck(): void {
  startupCheckDone = false;
}

/** Live Zerodha connection state: token status from kiteAuth and feed status from the WebSocket telemetry. */
export function useKiteConnection(): KiteConnection {
  const [auth, setAuth] = useState<KiteAuthState>(() => kiteAuth.getState());
  const [feed, setFeed] = useState<StreamerTelemetry>(() => kiteFeedSocket.getTelemetry());

  useEffect(() => {
    setAuth(kiteAuth.getState());
    setFeed(kiteFeedSocket.getTelemetry());
    const offAuth = kiteAuth.subscribe(setAuth);
    const offFeed = kiteFeedSocket.addTelemetryListener(setFeed);
    checkSavedTokenOnce();
    return () => {
      offAuth();
      offFeed();
    };
  }, []);

  return { auth, feed };
}
