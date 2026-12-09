// Cloudflare Pages Function: same-site /api proxy for the BFF migration.
//
// Handles EVERY /api/* request on the Pages domain and forwards it to the Azure
// backend (stripping the /api prefix), so the BFF session cookie is FIRST-PARTY.
//
// Why a Pages Function instead of a standalone Worker + route: the greensglobal.com
// DNS zone lives on a DIFFERENT Cloudflare account (Craftywebbies) where we have no
// Workers permission, so a zone-level Worker Route can't be created. A Pages
// Function ships as part of THIS Pages deployment (on our own account), runs
// same-origin, and needs no Worker, no route, and no cross-account access.
// See docs/BFF-Migration-Plan.md.
//
// [[path]] is a catch-all, so this file handles /api and everything under it.
// Only /api/* hits this - all other paths are served as normal Pages static
// assets (so _headers / _redirects / the SPA fallback are untouched).

// Backend origins (Azure's randomized default hostnames - see the Asana OAuth
// setup note). Overridable per Pages project via an API_ORIGIN env var.
const DEV_ORIGIN  = 'https://greens-nexus-api-dev-a6fad4brawevg8de.westus2-01.azurewebsites.net';
const PROD_ORIGIN = 'https://greens-nexus-api-ejfxdjcbevfxb2ht.westus2-01.azurewebsites.net';

// Security headers on what comes back (12/09/2026). Cloudflare does not apply
// public/_headers to a Function's response, so the API's own HTML pages (the
// Outlook / briefing action pages, the preview sign-in page) reached through
// /api had no nosniff, no Referrer-Policy and no framing rule. Each header is
// added only when the API did not send its own (the e-sign copy-code page
// carries a CSP of its own and keeps it). A CSP goes ONLY on an HTML page that
// is shown, never on JSON, a file or a download. The API's pages are plain
// HTML with inline styles and no script.
const API_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: https:; "
  + "form-action 'self'; frame-ancestors 'self'; base-uri 'none'";

function withSecurityHeaders(response) {
  if (response.status === 101 || response.webSocket) return response;
  // new Response(body, response) is Cloudflare's own way to get mutable
  // headers: it keeps every header, each Set-Cookie included.
  const out = new Response(response.body, response);
  const add = (name, value) => { if (!out.headers.has(name)) out.headers.set(name, value); };
  add('X-Content-Type-Options', 'nosniff');
  add('Referrer-Policy', 'strict-origin-when-cross-origin');
  const type = (out.headers.get('content-type') || '').toLowerCase();
  const download = /attachment/i.test(out.headers.get('content-disposition') || '');
  if (type.startsWith('text/html') && !download) {
    add('Content-Security-Policy', API_PAGE_CSP);
    add('X-Frame-Options', 'SAMEORIGIN');
  }
  return out;
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  // Pick the backend: explicit override, else by hostname (dev.* -> dev backend).
  // The dev project's own addresses - its branch previews,
  // <build>.greens-nexus-dev.pages.dev, which Build Mode pins open (11/13/2026),
  // and the bare project address - ALWAYS reach the dev backend, whatever
  // API_ORIGIN says: a preview runs code that has not been reviewed yet and
  // must never touch production.
  const devProject = /(^|\.)greens-nexus-dev\.pages\.dev$/.test(url.hostname);
  const origin = devProject ? DEV_ORIGIN
    : ((env && env.API_ORIGIN) || (url.hostname.startsWith('dev.') ? DEV_ORIGIN : PROD_ORIGIN));

  // Strip the /api prefix: /api/auth/callback -> /auth/callback ; /api -> /
  const backendPath = url.pathname.replace(/^\/api/, '') || '/';
  const target = origin.replace(/\/+$/, '') + backendPath + url.search;

  // Rebuild the request to the backend, preserving method, headers (Cookie
  // included), and body. redirect:'manual' so the 302 from /auth/callback is
  // handed to the BROWSER (which follows it) - that's what lets the backend's
  // Set-Cookie land first-party on the browser.
  //
  // X-Forwarded-For is REPLACED with the visitor address Cloudflare handed this
  // function (cf-connecting-ip - the browser cannot set it). The browser can
  // send its own X-Forwarded-For, and the API keys its rate limits and audit
  // IPs on this header (backend/client_ip.py), so it must not survive the hop.
  //
  // X-Nexus-Edge carries the NEXUS_EDGE_SECRET Pages env var (the same value as
  // the API's app setting): it is what tells the API this hop is ours, so it
  // believes the forwarded address (backend/client_ip.py). Whatever the
  // browser sent under that name is dropped first.
  const headers = new Headers(request.headers);
  const visitor = request.headers.get('cf-connecting-ip');
  if (visitor) headers.set('X-Forwarded-For', visitor);
  else headers.delete('X-Forwarded-For');
  headers.delete('X-Nexus-Edge');
  if (env && env.NEXUS_EDGE_SECRET) headers.set('X-Nexus-Edge', env.NEXUS_EDGE_SECRET);
  const proxied = new Request(target, {
    method: request.method,
    headers,
    body: (request.method === 'GET' || request.method === 'HEAD') ? undefined : request.body,
    redirect: 'manual',
  });

  // The backend response with its headers - ALL of them, including the
  // multiple Set-Cookie headers (session + csrf + login-cookie clear), which
  // new Headers(...) keeps - plus the security headers it lacks. A 101 / a
  // body-less redirect passes through the same way.
  return withSecurityHeaders(await fetch(proxied));
}
