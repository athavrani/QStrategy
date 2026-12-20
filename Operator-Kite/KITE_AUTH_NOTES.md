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

## Sign in with Zerodha (official, recommended)

Settings ? Zerodha Kite connection ? *Kite Connect (official)* ? **Sign in with Zerodha**.

1. The app opens `https://kite.zerodha.com/connect/login?v=3&api_key=<key>&redirect_params=st%3D<state>%26cc%3D<challenge>` in the system browser. You log in, including two-factor authentication, on Zerodha's own page; the app never sees the password or code.
2. Zerodha redirects to the token service you registered as the Redirect URL (`<service>/callback`), which holds the `api_secret`, exchanges the `request_token` (`POST /session/token`, checksum `SHA256(api_key + request_token + api_secret)`) and keeps the `access_token` for two minutes under a one-time code.
3. The service returns a page that opens `kitestrategy://kite-auth?code=<code>&state=<state>`. The access token is never in a URL.
4. The app checks `state`, then `POST <service>/redeem {code, verifier}`. The service releases the token once, only if `SHA256(verifier)` equals the challenge sent in step 1 (PKCE, RFC 7636). The app then connects in ACCESS_TOKEN mode.

Why PKCE and `state`: an Android custom URL scheme can be claimed by another installed app. Such an app could read the deep link, but the code is useless without the verifier, which never leaves this phone, and `state` ties the returning link to the sign-in this app started. A stray link with the wrong `state` does not cancel a sign-in that is still waiting.

Reference service: `backend/kite-token-worker/` (Cloudflare Worker, setup in its README). It is tested together with the app code in `src/__tests__/KiteOfficialLogin.test.ts`.

Not verified live: the redirect, the exchange and the ACCESS_TOKEN WebSocket and REST calls need a Kite Connect api_key and a deployed service, which I did not have. Everything on the wire was tested against fakes built from the documentation.

## Free-tier web login (opt-in, unofficial)

Kite Connect API keys are a paid subscription, so ENCTOKEN mode offers **Log in to Zerodha here (free, no API key)**. It was first rejected (see the table below) and was added later at the owner's request as an explicit opt-in. It is not the recommended route.

How it works (`KiteWebLogin.ts`, `KiteWebLoginModal.tsx`):

* A `react-native-webview` loads `https://kite.zerodha.com/` in an incognito session with shared and third-party cookies off, a single window, no file access and no mixed content.
* Navigation is limited to https `kite.zerodha.com`; anything else is blocked.
* No JavaScript is injected and there is no `onMessage` bridge, so the app code never sees what is typed on the page (password, TOTP).
* Once the URL is a signed-in page (`/dashboard`, `/positions`, ...), the native `CookieManager` (`@react-native-cookies/cookies`) reads `enctoken` for `kite.zerodha.com`. The native store returns `HttpOnly` cookies as well.
* The token is validated against Zerodha (`/user/profile`) and saved to the keystore. On success the WebView cookies are wiped; on failure they are kept so the user can retry; Cancel wipes them.
* The action is gated by the device-authentication prompt used for other credential changes.

Risks: it relies on Zerodha's undocumented web session and can break without notice; embedded login is discouraged for native apps (RFC 8252); Zerodha's login page may behave differently inside Android WebView; logging in here may end other web sessions. Not tested on a real device.

## Other ways to get the `enctoken` that were considered and rejected

| Idea | Result |
|---|---|
| Read the `Cookie` header or `document.cookie` | A web page cannot read another origin's cookies, and the Kite session cookies are, as far as I could tell, `HttpOnly`, so not even same-origin script sees them (not verified; DevTools shows them because it sees raw requests). A bookmarklet or injected script cannot do it either. |
| Browser extension or desktop helper | Works, but still extracts the web session, and the token then has to be moved to the phone. |
| Script the login with the user id, password and TOTP secret | Not built: it needs the password and the TOTP secret stored, and automated login is the pattern brokers prohibit. |

None of these removes the daily login: every Zerodha token lapses at about 06:00 IST and re-login needs two-factor authentication.

The official `/session/token` response also contains an `enctoken` field. The app does not use it: it is the web-session token, and it was never tested against the official endpoints.
