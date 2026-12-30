import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';

// Switch Person (Neil, 12/02/2026): the next session is started as the REAL
// person first - a refusal leaves the current session as it was - and only
// then is the old one ended and the app reloaded as the new person.

vi.mock('@azure/msal-react', () => ({
  useMsal: () => ({ instance: {}, accounts: [{ name: 'Pat Lee', username: 'pat@greensglobal.com' }], inProgress: 'none' }),
}));
vi.mock('../bffAuth', () => ({ BFF_MODE: false, bffLogout: vi.fn() }));

const calls = [];
const startAsSelf = vi.fn();
const stopAsSelf = vi.fn();
const setId = vi.fn();
vi.mock('../api', () => ({
  api: new Proxy({}, {
    get: (_, k) => {
      if (k === 'getMyRole') return () => Promise.resolve({ role: 'manager', level: 3 });
      if (k === 'startActAsAsSelf') return startAsSelf;
      if (k === 'stopActAsAsSelf') return stopAsSelf;
      return () => Promise.resolve([]);
    },
  }),
  setActAsSessionId: (...a) => { calls.push(['setId', ...a]); setId(...a); },
  getActAsSessionId: () => 'old-session',
  renewActAsSessionId: (...a) => calls.push(['renew', ...a]),
}));

const { RoleProvider, useRole } = await import('./RoleContext');

let api;
function Probe() { api = useRole(); return <div data-testid="ready">{api.loading ? '' : 'ok'}</div>; }

const original = window.location;
const assign = vi.fn();
beforeEach(() => {
  calls.length = 0;
  startAsSelf.mockReset(); stopAsSelf.mockReset(); setId.mockReset(); assign.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...original, assign } });
});
afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'location', { configurable: true, value: original });
  sessionStorage.clear();
});

describe('switchActAs', () => {
  it('starts the new session first, then ends the old one, then reloads', async () => {
    startAsSelf.mockImplementation(async (email) => {
      calls.push(['start', email]);
      return { session_id: 'new-session', target_email: email, target_name: 'Bo Diaz', expires_at: '2026-12-03T02:00:00Z' };
    });
    stopAsSelf.mockImplementation(async (id) => { calls.push(['stop', id]); return { ok: true }; });
    render(<RoleProvider><Probe /></RoleProvider>);
    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('ok'));
    await api.switchActAs('bo@greensglobal.com');
    expect(calls.filter((c) => c[0] !== 'setId' || c[1] === 'new-session')).toEqual([
      ['start', 'bo@greensglobal.com'], ['stop', 'old-session'], ['setId', 'new-session'],
    ]);
    expect(JSON.parse(sessionStorage.getItem('nexus:act-as-info')).targetName).toBe('Bo Diaz');
    expect(assign).toHaveBeenCalledWith('/');
  });

  it('a refused start leaves the current session alone', async () => {
    startAsSelf.mockRejectedValue(new Error('Not found'));
    render(<RoleProvider><Probe /></RoleProvider>);
    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('ok'));
    setId.mockClear();
    await expect(api.switchActAs('nobody@greensglobal.com')).rejects.toThrow('Not found');
    expect(stopAsSelf).not.toHaveBeenCalled();
    expect(setId).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });
});

// Keep Acting (12/30/2026): the same person again, with the page and what is typed in it left alone.
describe('keepActingAs', () => {
  it('starts a new session for the same person without reloading or clearing anything', async () => {
    sessionStorage.setItem('nexus:act-as-info', JSON.stringify({ sessionId: 'old-session', targetEmail: 'bo@greensglobal.com', targetName: 'Bo Diaz', expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    startAsSelf.mockResolvedValue({ session_id: 'new-session', target_email: 'bo@greensglobal.com', target_name: 'Bo Diaz', expires_at: '2099-12-31T02:00:00Z' });
    stopAsSelf.mockResolvedValue({ ok: true });
    render(<RoleProvider><Probe /></RoleProvider>);
    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('ok'));
    setId.mockClear();
    await waitFor(() => api.keepActingAs());
    expect(startAsSelf).toHaveBeenCalledWith('bo@greensglobal.com');
    expect(calls).toContainEqual(['renew', 'new-session']);
    expect(stopAsSelf).toHaveBeenCalledWith('old-session');
    expect(setId).not.toHaveBeenCalled();                 // that one empties every cache
    expect(assign).not.toHaveBeenCalled();
    await waitFor(() => expect(api.actingAs.expiresAt).toBe('2099-12-31T02:00:00Z'));
  });
});
