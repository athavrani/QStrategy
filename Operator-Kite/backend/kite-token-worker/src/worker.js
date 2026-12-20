// Cloudflare Worker entry: adapts the platform's Request/Response to the pure core in core.js.
import { route } from './core.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const query = Object.fromEntries(url.searchParams);
    const res = await route(
      { method: request.method, pathname: url.pathname, query, readJson: () => request.json() },
      env,
      { fetch: (u, init) => fetch(u, init), crypto }
    );
    return new Response(res.body, { status: res.status, headers: res.headers });
  },
};
