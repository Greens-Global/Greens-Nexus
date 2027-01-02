import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// A tapped notification opened inside the running Nexus (01/01/2027): it used
// to load the page again over whatever was being written.
const guard = vi.hoisted(() => ({ unsaved: false, leave: true }));
vi.mock('./dialogGuard', () => ({ hasUnsavedWork: () => guard.unsaved, askToLeave: vi.fn(async () => guard.leave) }));
const { openHere, listenForOpens } = await import('./pushOpen');
const { takePendingOpen } = await import('./pendingOpen');
const { askToLeave } = await import('./dialogGuard');

const heard = vi.fn();
beforeEach(() => {
  document.body.innerHTML = '<main id="nx-main"></main>';
  window.history.replaceState({ depth: 2 }, '', '/workday');
  guard.unsaved = false; guard.leave = true; askToLeave.mockClear(); heard.mockReset();
  window.addEventListener('nexus:navigate', heard); window.addEventListener('popstate', heard);
});
afterEach(() => { window.removeEventListener('nexus:navigate', heard); window.removeEventListener('popstate', heard); });

describe('openHere', () => {
  it('a plain screen is one step of history, which App moves on', () => {
    expect(openHere('/itemmanagement/mystuff')).toBe(true);
    expect(window.location.pathname).toBe('/itemmanagement/mystuff');
    expect(heard.mock.calls[0][0].state).toMatchObject({ depth: 3 });
  });

  it('a task opens the way the bell opens it', () => {
    expect(openHere('/tasks?task=t1')).toBe(true);
    expect(heard.mock.calls[0][0].detail).toEqual({ view: 'tasks', sub: 'mine' });
    expect(takePendingOpen('task')).toBe('t1');
    expect(window.location.pathname).toBe('/workday');         // App writes the address
  });

  it('with something unsaved it asks, and goes only on Discard', async () => {
    const load = vi.fn();
    guard.unsaved = true; guard.leave = false;
    expect(openHere('/approvals', load)).toBe(true);
    await Promise.resolve(); await Promise.resolve();
    expect(askToLeave).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/workday');
    guard.leave = true;
    openHere('/approvals', load);
    await Promise.resolve(); await Promise.resolve();
    expect(load).toHaveBeenCalledWith(expect.stringMatching(/\/approvals$/));
  });

  it('leaves to the worker what it cannot open here: signed out, another site, an address with a query', () => {
    expect(openHere('https://evil.example/x')).toBe(false);
    expect(openHere('/timeclock/timesheet?start=2026-12-01&do=submit')).toBe(false);
    document.body.innerHTML = '';
    expect(openHere('/approvals')).toBe(false);
  });

  it('answers the worker on the message\'s own port', () => {
    let on;
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { addEventListener: (_, fn) => { on = fn; }, startMessages: vi.fn() } });
    listenForOpens();
    const port = { postMessage: vi.fn() };
    on({ data: { type: 'nexus:open', url: '/notes' }, ports: [port] });
    expect(port.postMessage).toHaveBeenCalledWith({ ok: true });
    delete navigator.serviceWorker;
  });
});
