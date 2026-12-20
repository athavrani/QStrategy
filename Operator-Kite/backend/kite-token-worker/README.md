# Kite token exchange service (reference backend)

A small Cloudflare Worker that finishes Zerodha's **official Kite Connect login** for the KiteStrategy app. It holds the
`api_secret`, which must never be placed in a mobile app, and hands the app a one-time code instead of the token itself.

```
app ──open──▶ kite.zerodha.com/connect/login?api_key=KEY&redirect_params=st=…&cc=…   (system browser: you log in there)
Zerodha ──redirect──▶ https://<worker>/callback?request_token=…&st=…&cc=…
worker: exchange request_token + api_secret ▶ api.kite.trade/session/token, keep the access_token 2 min under a one-time code
worker ──page──▶ kitestrategy://kite-auth?code=…&state=…        (opens the app)
app ──POST /redeem {code, PKCE verifier}──▶ worker ──▶ {api_key, access_token, user_id}   (once)
```

* The password and two-factor code are typed only on Zerodha's own page, in your browser.
* The access token never appears in a URL. The deep link carries a one-time code; redeeming it needs the PKCE verifier
  that only the app that started the sign-in knows, so another app that intercepts the link gets nothing.
* The `state` value ties the returning link to the sign-in the app started.

## Deploy

Needs a Kite Connect developer account (<https://developers.kite.trade/>) and a free Cloudflare account.

1. In the Kite developer console create an app. Note its **api_key** and **api_secret**.
2. `npm i -g wrangler` (or use `npx wrangler`) and `wrangler login`.
3. From this folder: `npx wrangler kv namespace create TOKENS`, then put the printed id into `wrangler.toml`.
4. Put your api_key into `KITE_API_KEY` in `wrangler.toml`.
5. `npx wrangler secret put KITE_API_SECRET`, paste the secret when asked. It is stored by Cloudflare, not in a file.
6. `npx wrangler deploy`. Note the URL it prints, e.g. `https://kite-token-worker.<you>.workers.dev`.
7. In the Kite developer console set the **Redirect URL** to `https://<that url>/callback`.
8. In the app: Settings → Zerodha Kite connection → Kite Connect (official) → enter the api_key and the worker URL,
   then **Sign in with Zerodha**.

## Limits and notes

* A Zerodha token still lapses at about 06:00 IST every day; each morning is one tap plus Zerodha's login.
* Workers KV is eventually consistent. The code is read a few seconds after it is written, from the same place, so
  this works in practice; if you see "invalid or expired" right after signing in, use a Durable Object instead of KV.
* `/redeem` returns the token only once and only with the correct verifier. Anyone can start a login with your api_key,
  but only on their own Zerodha account, and the result can be redeemed only by whoever holds the matching verifier.
* Rotating the `api_secret` in the Kite console requires `wrangler secret put KITE_API_SECRET` again.
* Nothing is logged. Do not add logging of request URLs: they contain the `request_token`.
