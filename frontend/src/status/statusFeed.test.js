import { describe, it, expect } from 'vitest';
import { onRequest, clean } from '../../functions/status-feed.js';
import { outsideWords } from './outsideFeed';

// Nexus Status's copy outside Nexus (functions/status-feed.js): off until a
// KV namespace and the secret are set; only the secret writes; it keeps
// headlines only, whatever is sent.

function fakeKv() {
  const m = new Map();
  return { get: async (k, type) => (m.has(k) ? (type === 'json' ? JSON.parse(m.get(k)) : m.get(k)) : null), put: async (k, v) => { m.set(k, v); }, m };
}
const call = (method, { env = {}, body, secret } = {}) => onRequest({
  env,
  request: new Request('https://nexus.example.com/status-feed', {
    method, body: body == null ? undefined : JSON.stringify(body),
    headers: secret ? { 'X-Status-Secret': secret, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' },
  }),
});

describe('status-feed', () => {
  it('says it is not set up until the KV namespace is bound', async () => {
    const r = await call('GET');
    expect(await r.json()).toEqual({ enabled: false });
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect((await call('POST', { body: { kind: 'probe', ok: true } })).status).toBe(503);
  });

  it('takes a write only with the secret, and keeps headlines only', async () => {
    const kv = fakeKv();
    const env = { NEXUS_STATUS: kv, NEXUS_STATUS_SECRET: 's3cret' };
    const body = { kind: 'snapshot', updatedAt: '2026-12-10T18:00:00Z',
      open: [{ title: 'Time Sheets Are Not Saving', impact: 'down', stage: 'identified', modules: ['myhr'], lastUpdate: 'x'.repeat(500),
        createdBy: 'ada@example.com', meToo: 12 }], planned: [] };
    expect((await call('POST', { env, body })).status).toBe(403);
    expect((await call('POST', { env, body, secret: 'wrong' })).status).toBe(403);
    expect((await call('POST', { env, body, secret: 's3cret' })).status).toBe(200);
    const got = await (await call('GET', { env })).json();
    expect(got.enabled).toBe(true);
    expect(got.snapshot.open[0].title).toBe('Time Sheets Are Not Saving');
    expect(got.snapshot.open[0].lastUpdate).toHaveLength(300);
    expect(JSON.stringify(got)).not.toMatch(/ada@example|meToo|createdBy/);
  });

  it('refuses an unknown kind and anything too large', async () => {
    const env = { NEXUS_STATUS: fakeKv(), NEXUS_STATUS_SECRET: 's' };
    expect((await call('POST', { env, body: { kind: 'other' }, secret: 's' })).status).toBe(400);
    expect((await call('POST', { env, body: { kind: 'probe', pad: 'x'.repeat(70 * 1024) }, secret: 's' })).status).toBe(413);
    expect(clean({ kind: 'probe', ok: 1, failing: ['backend API'], extra: 'y' })).toEqual({ kind: 'probe', ok: true, at: '', failing: ['backend API'] });
  });

  it('gives the red bar one line of what IT already knows', () => {
    expect(outsideWords({ enabled: false })).toBe('');
    expect(outsideWords({ enabled: true, snapshot: { open: [] } })).toBe('');
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    expect(outsideWords({ enabled: true, snapshot: { open: [] }, probe: { ok: false, at } })).toMatch(/^Our own check could not reach Nexus either at \d{1,2}:\d{2} [AP]M\.$/);
    expect(outsideWords({ enabled: true, snapshot: { open: [] }, probe: { ok: false, at: '2026-01-01T00:00:00Z' } })).toBe('');
    expect(outsideWords({ enabled: true, snapshot: { open: [{ title: 'Sign-In Failing', lastUpdate: 'Microsoft is down.\nMore soon.' }, { title: 'B' }] } }))
      .toBe('IT is on it: Sign-In Failing (and 1 more) - Microsoft is down.');
  });
});
