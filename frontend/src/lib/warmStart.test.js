// The head start on sign-in (lib/warmStart.js): the role and the groups are
// asked for once, beside the policy check, and RoleContext's own reads reuse
// the answers.
//
//     npx vitest run src/lib/warmStart.test.js
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const okJson = (body) => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(body), json: async () => body, clone() { return this; } });

async function load() {
  vi.resetModules();
  const { api } = await import('../api');
  const { warmStart } = await import('./warmStart');
  return { api, warmStart };
}

const paths = (fetchMock) => fetchMock.mock.calls.map(([url]) => new URL(String(url), 'http://x').pathname);

describe('the head start on sign-in', () => {
  let online;
  beforeEach(() => {
    online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
    sessionStorage.clear();
  });
  afterEach(() => { online.mockRestore(); vi.unstubAllGlobals(); });

  it('asks for the role and the groups once, and the app reuses the answers', async () => {
    const fetchMock = vi.fn(async (url) => okJson(String(url).includes('/roles/me') ? { role: 'manager', level: 3 } : [{ id: 'g1' }]));
    vi.stubGlobal('fetch', fetchMock);
    const { api, warmStart } = await load();
    warmStart();
    // RoleContext's own reads, a moment later.
    const [role, groups] = await Promise.all([api.getMyRole(), api.getGroups()]);
    expect(role).toEqual({ role: 'manager', level: 3 });
    expect(groups).toEqual([{ id: 'g1' }]);
    expect(paths(fetchMock).filter((p) => p.endsWith('/roles/me'))).toHaveLength(1);
    expect(paths(fetchMock).filter((p) => p.endsWith('/groups'))).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('survives the app opening with no Act As session, and not one that has ended', async () => {
    const fetchMock = vi.fn(async (url, init) => okJson({ role: 'manager', as: init?.headers?.['X-Act-As-Session'] || '' }));
    vi.stubGlobal('fetch', fetchMock);
    // An ordinary load: RoleContext says "no Act As session" - nothing changed, the answer is kept.
    let mod = await load();
    let { setActAsSessionId } = await import('../api');
    mod.warmStart();
    setActAsSessionId(null);
    await expect(mod.api.getMyRole()).resolves.toEqual({ role: 'manager', as: '' });
    expect(paths(fetchMock).filter((p) => p.endsWith('/roles/me'))).toHaveLength(1);

    // A load with an Act As session that has ended: the head start went out as
    // the other person, so it is thrown away and the role is read again.
    fetchMock.mockClear();
    sessionStorage.setItem('nexus:act-as-session', 'old-session');
    mod = await load();
    ({ setActAsSessionId } = await import('../api'));
    const { getActAsSessionId } = await import('../api');
    expect(getActAsSessionId()).toBe('old-session');
    mod.warmStart();
    setActAsSessionId(null);
    await expect(mod.api.getMyRole()).resolves.toEqual({ role: 'manager', as: '' });
    expect(paths(fetchMock).filter((p) => p.endsWith('/roles/me'))).toHaveLength(2);
  });

  it('sends nothing with no signal', async () => {
    const fetchMock = vi.fn(async () => okJson({}));
    vi.stubGlobal('fetch', fetchMock);
    online.mockReturnValue(false);
    const { warmStart } = await load();
    warmStart();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a head start that fails is dropped, and the app reads for itself', async () => {
    let fail = true;
    const fetchMock = vi.fn(async () => {
      if (fail) return { ok: false, status: 403, headers: new Headers(), json: async () => ({ detail: 'no' }), text: async () => '{"detail":"no"}', clone() { return this; } };
      return okJson({ role: 'employee', level: 1 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { api, warmStart } = await load();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    warmStart();
    await new Promise((r) => setTimeout(r, 20));
    fail = false;
    await expect(api.getMyRole()).resolves.toEqual({ role: 'employee', level: 1 });
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('never throws, whatever the reads do', async () => {
    const { api, warmStart } = await load();
    const role = vi.spyOn(api, 'getMyRole').mockImplementation(() => { throw new Error('boom'); });
    const groups = vi.spyOn(api, 'getGroups').mockReturnValue(undefined);
    expect(() => warmStart()).not.toThrow();
    expect(role).toHaveBeenCalledTimes(1);
    expect(groups).toHaveBeenCalledTimes(1);
  });
});
