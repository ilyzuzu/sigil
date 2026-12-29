// Sigil: forwards https://api.sigilapp.net to the key server on Kinetic (port 25597).
// Deployed as the Cloudflare Worker "sigil-api" with the route api.sigilapp.net/*.
// origin.sigilapp.net is a DNS-only record for the server's IP: Workers can't
// fetch a bare IP address, and Cloudflare's free plan can't change the port.
// PROXY_SECRET (a Worker secret, the same as proxySecret in the server's
// config.json) lets the server trust the visitor address in X-Sigil-Client-IP.
const ORIGIN = 'http://origin.sigilapp.net:25597';
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set('X-Sigil-Client-IP', request.headers.get('CF-Connecting-IP') || '');
    if (env.PROXY_SECRET) headers.set('X-Sigil-Proxy', env.PROXY_SECRET);
    const init = { method: request.method, headers, redirect: 'manual' };
    if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;
    try {
      return await fetch(ORIGIN + url.pathname + url.search, init);
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Sigil server unreachable' }), { status: 502, headers: { 'Content-Type': 'application/json' } });
    }
  },
};
