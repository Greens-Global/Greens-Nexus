// Cloudflare Pages Function: /status-feed - Nexus Status's copy OUTSIDE Nexus
// (Neil, 12/10/2026; set up by Visesh, docs/Nexus-Status.md).
//
// When the Nexus API itself is down, the app cannot ask it what is wrong.
// This keeps the last headlines somewhere that does not depend on it: the
// API sends them here after every Status change (routers/status.py
// `mirror_payload`), and the GitHub uptime probe (.github/workflows/uptime.yml)
// says whether the API answered. The red "Service is reconnecting" bar reads
// it while the API is not answering.
//
//   GET  -> { enabled, snapshot, probe }   anyone who loads the site
//   POST -> stores { kind: 'snapshot' | 'probe', ... }, only with the shared
//           secret in X-Status-Secret
//
// OFF until Visesh binds a KV namespace as NEXUS_STATUS and sets the secret
// NEXUS_STATUS_SECRET on the Pages project: until then GET answers
// { enabled: false } and POST refuses. What it holds is headlines only -
// titles, impact, stage, module keys, times and the last update's first 300
// characters. Never a person, an email address or a count.
const MAX_BYTES = 64 * 1024;
const KINDS = new Set(['snapshot', 'probe']);
const JSON_HEAD = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEAD });

// Compare the secret in constant time, so the answer's timing says nothing about it.
async function sameSecret(given, expected) {
  if (!given || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(given)), crypto.subtle.digest('SHA-256', enc.encode(expected))]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

const str = (v, max) => String(v ?? '').slice(0, max);
const head = (d) => ({
  title: str(d?.title, 140), impact: str(d?.impact, 20), stage: str(d?.stage, 20),
  modules: Array.isArray(d?.modules) ? d.modules.slice(0, 30).map((m) => str(m, 40)) : [],
  startsAt: str(d?.startsAt, 40), endsAt: str(d?.endsAt, 40), nextUpdateAt: str(d?.nextUpdateAt, 40), lastUpdate: str(d?.lastUpdate, 300),
});

/** Keep only the known keys, at their known sizes - whatever was sent. */
export function clean(body) {
  if (!body || typeof body !== 'object' || !KINDS.has(body.kind)) return null;
  if (body.kind === 'probe') {
    return { kind: 'probe', ok: !!body.ok, at: str(body.at, 40), failing: Array.isArray(body.failing) ? body.failing.slice(0, 10).map((f) => str(f, 80)) : [] };
  }
  return {
    kind: 'snapshot', updatedAt: str(body.updatedAt, 40),
    open: Array.isArray(body.open) ? body.open.slice(0, 20).map(head) : [],
    planned: Array.isArray(body.planned) ? body.planned.slice(0, 20).map(head) : [],
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  const kv = env && env.NEXUS_STATUS;
  if (request.method === 'GET' || request.method === 'HEAD') {
    if (!kv) return answer({ enabled: false });
    const [snapshot, probe] = await Promise.all([kv.get('snapshot', 'json'), kv.get('probe', 'json')]);
    return answer({ enabled: true, snapshot: snapshot || null, probe: probe || null });
  }
  if (request.method !== 'POST') return answer({ detail: 'Method not allowed' }, 405);
  if (!kv || !(env && env.NEXUS_STATUS_SECRET)) return answer({ detail: 'Not set up' }, 503);
  if (!(await sameSecret(request.headers.get('X-Status-Secret') || '', env.NEXUS_STATUS_SECRET))) return answer({ detail: 'Forbidden' }, 403);
  const text = await request.text();
  if (text.length > MAX_BYTES) return answer({ detail: 'Too large' }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return answer({ detail: 'Not JSON' }, 400); }
  const row = clean(body);
  if (!row) return answer({ detail: 'Unknown kind' }, 400);
  await kv.put(row.kind, JSON.stringify({ ...row, storedAt: new Date().toISOString() }));
  return answer({ ok: true });
}
