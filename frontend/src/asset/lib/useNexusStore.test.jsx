import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

// 01/01/2027. What is an edit and what is a copy the module loaded: coming back to the module in
// the same tab re-sent all 113 assets as edited (and colleagues' saves met "someone else changed
// it first"), and an edit made before the first answer was never sent.
const h = vi.hoisted(() => ({ saved: [], answer: null, ws: null }));
vi.mock('../../api.js', () => { const api = {
  getPropertyWorkspace: () => new Promise((res, rej) => { h.answer = { ok: () => res(JSON.parse(JSON.stringify(h.ws))), fail: () => rej(new Error('down')) }; }),
  getPropertyWorkspaceTs: async () => ({ _ts: h.ws._ts }),
  saveAssetChanges: async (b) => { h.saved.push(JSON.parse(JSON.stringify(b))); h.ws = { ...h.ws, _ts: h.ws._ts + 1, warranties: [...h.ws.warranties, ...(b.warranties?.upsert || [])] }; return { ok: true, _ts: h.ws._ts, conflicts: [], revs: {} }; },
}; return { api, default: api }; });

let useNexusStore, sync;
const tick = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const answer = async (how = 'ok') => { await act(async () => { h.answer[how](); await vi.advanceTimersByTimeAsync(1); }); };
const addRoof = (r) => act(() => r.result.current[1]((s) => ({ ...s, warranties: [...s.warranties, { id: 'w', propertyId: 'p', scope: 'Roof' }] })));

beforeEach(async () => {
  vi.resetModules(); vi.useFakeTimers(); localStorage.clear();
  h.saved = []; h.ws = { properties: [{ id: 'p', name: 'P', _rev: '1' }, { id: 'q', name: 'Q', _rev: '1' }], warranties: [], logs: [{ id: 'l' }], _ts: 5 };
  sync = await import('./sync.js');
  ({ useNexusStore } = await import('./useNexusStore.js'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('useNexusStore', () => {
  it('sends nothing for a copy it loaded, on the first visit or the next', async () => {
    for (let visit = 0; visit < 3; visit += 1) {
      const r = renderHook(() => useNexusStore());
      await answer(); await tick(2000);
      expect(r.result.current[0].properties).toHaveLength(2);
      r.unmount();
    }
    expect(h.saved).toEqual([]);
  });

  it('an edit made on the cached copy before the server answers is sent and stays', async () => {
    localStorage.setItem(sync.storageKey(), JSON.stringify(h.ws));
    const r = renderHook(() => useNexusStore());
    expect(r.result.current[0].properties).toHaveLength(2);
    addRoof(r);
    await answer(); await tick(1000);                       // the old copy arrives while the edit waits
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0].warranties.upsert.map((w) => w.id)).toEqual(['w']);
    expect(h.saved[0].properties).toBeUndefined();
    await answer();                                         // the re-read after the save
    expect(r.result.current[0].warranties.map((w) => w.id)).toEqual(['w']);
  });

  it('an answer older than the save it crossed is read again', async () => {
    localStorage.setItem(sync.storageKey(), JSON.stringify(h.ws));
    const old = JSON.parse(JSON.stringify(h.ws));
    const r = renderHook(() => useNexusStore());
    addRoof(r);
    await tick(1000);                                       // saved first
    expect(h.saved).toHaveLength(1);
    const now = h.ws; h.ws = old; await answer(); h.ws = now;
    await answer();
    expect(r.result.current[0].warranties.map((w) => w.id)).toEqual(['w']);
  });

  it('offline, an edit waiting to be sent is not painted over by the cache', async () => {
    localStorage.setItem(sync.storageKey(), JSON.stringify(h.ws));
    const r = renderHook(() => useNexusStore());
    addRoof(r);
    await answer('fail');
    expect(r.result.current[0].warranties).toHaveLength(1);
  });

  it('still sends an ordinary edit, and only its row', async () => {
    const r = renderHook(() => useNexusStore());
    await answer();
    act(() => r.result.current[1]((s) => ({ ...s, properties: s.properties.map((p) => (p.id === 'q' ? { ...p, name: 'Q2' } : p)) })));
    await tick(1000);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0].properties.upsert).toEqual([{ id: 'q', name: 'Q2', _rev: '1' }]);
  });
});
