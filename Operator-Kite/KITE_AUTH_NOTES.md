# Kite authentication: reference app vs. the official API

This app lets you choose between two connection modes. They are never substituted for one another silently: the mode is stored with the session, shown in Settings, and every request is built from it.

## What the reference desktop app does (`Zerodha 1.1`, C# WinForms)

Read from `Form1.cs`, `WebSocket.cs`, `Constants.cs`:

| Aspect | Reference app |
|---|---|
| Credential | `enctoken`, the session token of the Kite **web** front-end |
| WebSocket | `wss://ws.zerodha.com/?api_key=kitefront&user_id=<id>&enctoken=<url-encoded>&uid=<ms>&user-agent=kite3-web&version=3.0.0` |
| REST | `https://kite.zerodha.com/oms/...` with header `Authorization: enctoken <token>` |
| Subscribe | `{"a":"subscribe","v":[tokens]}` then `{"a":"mode","v":["full",[tokens]]}` |
| Packets | 8 / 28 / 32 / 44 / 184 bytes, prices ÷100 (÷10^7 currency, ÷10^4 BCD) |

Problems found in the reference while analysing it (not carried over):

* The token **and** a user id are hardcoded in `Form1.cs`. Anyone with that file has the session. Treat that token as compromised: log out of Kite (which invalidates it) and never reuse the pattern.
* No reconnection and no resubscription after a drop; the receive loop just stops.
* Packet bounds checks are commented out, so a short frame can throw or yield garbage.
* All integer fields are read as unsigned, so a negative index change (price below previous close) decodes as a huge number.
* Text frames (`order`, `error`, `message`) are parsed but ignored; a rejected token is not reported.

## What the official Kite Connect API requires

Source: <https://kite.trade/docs/connect/v3/>.

| Aspect | Official |
|---|---|
| Credential | `api_key` + `access_token`, obtained by the login flow: redirect with `request_token` → `POST /session/token` with `checksum = SHA256(api_key + request_token + api_secret)` |
| WebSocket | `wss://ws.kite.trade?api_key=<key>&access_token=<token>` |
| REST | `https://api.kite.trade/...` with `Authorization: token api_key:access_token` and `X-Kite-Version: 3` |
| Limits | 3000 instruments per connection, 3 connections per api_key |
| Expiry | access_token lapses at 06:00 IST the next day |

The `api_secret` must never be placed in a mobile app. The token exchange therefore needs a small backend you control; the app only ever receives the resulting `access_token`.

## Differences, compatibility and maintenance risk

| | `ENCTOKEN` (reference-style) | `ACCESS_TOKEN` (official) |
|---|---|---|
| Documented / supported by Zerodha | **No** | Yes |
| Identifies itself as | Zerodha's own web client (`api_key=kitefront`, `user-agent=kite3-web`) | Your registered app |
| Can change or stop working without notice | **Yes**, it is an internal interface | Versioned API |
| Terms of use | Likely outside the Kite Connect terms (using the web session from third-party software). **Check Zerodha's terms yourself before relying on it.** | Within the terms of your Kite Connect subscription |
| How you get a token | Copy it from a logged-in Kite web session (or from your own backend) | Login flow + backend token exchange |
| Session coupling | Tied to a web login; logging out or a master-logout invalidates it | Independent of the web session |
| Verified REST endpoints (this app, live test, 20 Dec 2026) | `/user/profile`, `/instruments/historical/...` work; **`/quote*` returned HTTP 400** | Documented, all endpoints |

Consequences for this app:

* Live prices come **only** from the WebSocket, in both modes. Kite sends a snapshot tick right after a subscription (observed live, also with the market closed), so option chains and quotes are built from the instruments list plus ticks. No feature depends on the REST `/quote` endpoints.
* The instruments list (`https://api.kite.trade/instruments`) was public (no credentials) in the live test.
* If Zerodha changes or blocks the web endpoints, `ENCTOKEN` mode stops working; switch to `ACCESS_TOKEN` mode. Nothing else in the app changes.

## Live compatibility check performed (20 Dec 2026, Sunday, market closed)

Run once with a user-supplied enctoken, read-only, nothing stored:

* `GET kite.zerodha.com/oms/user/profile` → 200 `success`.
* WebSocket to `wss://ws.zerodha.com` opened in about 0.5 s; subscribing three index tokens in `full`, `quote` and `ltp` mode returned one packet of each kind (32-, 28- and 8-byte), 0 skipped, 0 malformed. For NIFTY 50 the decoded `change` equalled `ltp − previous close` exactly, confirming the ÷100 divisor and the signed field.
* Text frames seen: `instruments_meta`, `app_code` (ignored safely).
* `GET /instruments/historical/<token>/<interval>` → candles `["2026-12-18T09:15:00+0530", o, h, l, c, volume]`.
* The 184-byte (`full`) packet for a tradable instrument, 44-byte stock quotes and market depth could not be observed live (market closed, indices only); they are covered by byte-level unit tests built from the documented layout. **Re-check them during market hours.**

## Token handling in this app

* Stored only in the device keystore (`expo-secure-store`), never in AsyncStorage, never logged, never in source or tests.
* Accepts a bare token, `enctoken <token>`, or the whole WebSocket URL; the user id is read from the URL or from `/user/profile`.
* Validated against `/user/profile`; rejected tokens move the connection to `EXPIRED` with the reason, and the WebSocket stops retrying until a new token is supplied.
* Optional **token service**: an HTTPS endpoint you control. The device calls it with a bearer secret and expects `{"enctoken":"…","user_id":"AB1234"}` or `{"api_key":"…","access_token":"…"}` (optionally under `data`). The service is responsible for obtaining the token legitimately (for example, the official login flow). The app never holds your password, TOTP or `api_secret`.
