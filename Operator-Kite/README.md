# KiteStrategy

A standalone React Native (Expo) trading and quantitative-strategy terminal whose market data comes from **Zerodha Kite**. It carries over the strategies, option-chain, radar, candle-recording and order-execution features of the original app, with every market-data and broker integration replaced by Kite. It depends on no other broker's API and shares no code, storage or configuration with the app it was derived from.

* Authentication, risks and verified behaviour: [KITE_AUTH_NOTES.md](./KITE_AUTH_NOTES.md)
* Connection code: `src/services/kite/`

## Run

```powershell
npm install
npm test            # unit tests
npm run scan:secrets
npx tsc --noEmit
npm run android     # needs the Android toolchain
```

## Connect

Settings → Zerodha connection.

**Recommended:** *Kite Connect (official)* → **Sign in with Zerodha**. You log in on Zerodha's own page in your browser; a small token service you run (`backend/kite-token-worker`) keeps the `api_secret`, and the app never sees your password or code. Setup is in that folder's README; the design is in [KITE_AUTH_NOTES.md](./KITE_AUTH_NOTES.md).

**Free tier (no API key, unofficial):** in `ENCTOKEN` mode tap **Log in to Zerodha here (free, no API key)**. You log in on kite.zerodha.com inside a locked-down in-app browser (private session, kite.zerodha.com only, no injected scripts); the app reads the `enctoken` session cookie with the native cookie store, validates it, saves it to the keystore and wipes the browser cookies. This uses Zerodha's undocumented web session and can stop working without notice; the app never reads your password or TOTP. Details in [KITE_AUTH_NOTES.md](./KITE_AUTH_NOTES.md).

Or enter a token yourself:

1. Choose a mode: `ENCTOKEN` (web-session token, as the reference desktop app; undocumented) or `ACCESS_TOKEN` (official Kite Connect api_key + access_token).
2. Paste the token (or the whole `wss://ws.zerodha.com/?...` URL). It is stored in the device keystore only.
3. Optionally configure a **token service** (HTTPS URL you control) and use *Fetch token*.
4. *Test connection* validates the token over REST and opens the WebSocket.

Tokens expire at about 06:00 IST every day.

## Instruments and subscription modes

Settings → Instruments. Add instruments by typing a Kite `instrument_token`, or search Zerodha's instruments list. Each instrument has its own mode:

| Mode | Packet | Contains |
|---|---|---|
| `ltp` | 8 bytes | last price |
| `quote` | 44 bytes (28 for indices) | price, volume, OHLC, buy/sell quantity |
| `full` | 184 bytes (32 for indices) | quote + open interest, timestamps, 5-level depth |

Up to 3000 instruments per connection (Kite limit).

## Layout

```
src/services/kite/
  kiteConstants.ts        endpoints, modes, segment table
  KiteBinaryCodec.ts      8/28/32/44/184-byte packet decoder, {a,v} messages
  KiteCredentialVault.ts  secure token storage, input parsing, expiry rule
  KiteAuthService.ts      validation, connection state, token service
  KiteFeedSocket.ts       WebSocket, subscriptions/modes, reconnect, watchdog
  KiteInstrumentService.ts instruments CSV, lookup, option chains
  KiteRestClient.ts       historical candles, orders, positions
```
