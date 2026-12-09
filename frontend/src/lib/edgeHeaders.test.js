// @vitest-environment node
// Security headers at the edge (12/09/2026): Cloudflare does not apply
// public/_headers to a Pages Function's response, so functions/api and
// functions/careers add them themselves. The careers page carries the app's
// own CSP, which must stay the one in public/_headers.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const root = resolve(__dirname, '../..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');

function headersCsp() {
  const m = read('public/_headers').match(/^\/\*\n {2}Content-Security-Policy: (.+)$/m);
  return m[1].trim();
}

const directives = (csp) => csp.split(';').map((d) => d.trim()).filter(Boolean);

describe('the CSP host lists', () => {
  it('names exact API and Supabase hosts, never a whole platform', () => {
    const csp = headersCsp();
    expect(csp).not.toMatch(/\*\.azurewebsites\.net/);
    expect(csp).not.toMatch(/\*\.supabase\.co/);
    for (const host of [
      'https://greens-nexus-api-ejfxdjcbevfxb2ht.westus2-01.azurewebsites.net',
      'https://greens-nexus-api-dev-a6fad4brawevg8de.westus2-01.azurewebsites.net',
      'https://occnthvvymisyijxebal.supabase.co', 'wss://occnthvvymisyijxebal.supabase.co',
      'https://xemoocdvqzhfbwjxcjdx.supabase.co', 'wss://xemoocdvqzhfbwjxcjdx.supabase.co',
    ]) expect(csp).toContain(host);
  });

  it('gives the careers page the same policy as every other page', async () => {
    const src = read('functions/careers/[[path]].js');
    const body = src.slice(src.indexOf('const APP_CSP = ['), src.indexOf("].join('; ')"));
    const listed = [...body.matchAll(/^ {2}"(.+)",$/gm)].map((m) => m[1]);
    expect(listed).toEqual(directives(headersCsp()));
  });
});

describe('functions/api', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  async function proxy(backend, reqHeaders = {}) {
    const seen = {};
    vi.stubGlobal('fetch', vi.fn(async (req) => { seen.req = req; return backend; }));
    const { onRequest } = await import('../../functions/api/[[path]].js');
    const request = new Request('https://dev.nexus.greensglobal.com/api/mail-actions/page', { headers: reqHeaders });
    const res = await onRequest({ request, env: { NEXUS_EDGE_SECRET: 'edge' } });
    return { res, sent: seen.req };
  }

  it('adds nosniff, a referrer rule and a CSP to an HTML page', async () => {
    const { res } = await proxy(new Response('<p>ok</p>', { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });

  it('never puts a CSP on JSON or a download, and keeps the API\'s own', async () => {
    let { res } = await proxy(new Response('{}', { headers: { 'content-type': 'application/json' } }));
    expect(res.headers.get('content-security-policy')).toBeNull();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    ({ res } = await proxy(new Response('<p/>', {
      headers: { 'content-type': 'text/html', 'content-disposition': 'attachment; filename="r.html"' },
    })));
    expect(res.headers.get('content-security-policy')).toBeNull();
    ({ res } = await proxy(new Response('<p/>', {
      headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'" },
    })));
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'");
  });

  it('replaces the forwarded address and the edge header the browser sent', async () => {
    const { sent } = await proxy(new Response('{}'), {
      'x-forwarded-for': '6.6.6.6', 'x-nexus-edge': 'guess', 'cf-connecting-ip': '1.2.3.4',
    });
    expect(sent.headers.get('x-forwarded-for')).toBe('1.2.3.4');
    expect(sent.headers.get('x-nexus-edge')).toBe('edge');
  });
});
