import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react';

// The whole module on a made-up portfolio (01/01/2027 review): what crossed from one asset or one
// row to another, and what the server hears about it.
const h = vi.hoisted(() => ({ saved: [], ws: null, reply: {} }));
vi.mock('../api.js', () => {
  const own = {
    getPropertyWorkspace: async () => JSON.parse(JSON.stringify(h.ws)),
    getPropertyWorkspaceTs: async () => ({ _ts: h.ws._ts }),
    saveAssetChanges: async (b) => { h.saved.push(JSON.parse(JSON.stringify(b))); return { ok: true, _ts: h.ws._ts, conflicts: [], revs: {}, ...h.reply }; },
    getPeopleDirectory: async () => [],
  };
  const api = new Proxy(own, { get: (t, k) => t[k] || (async () => null) });
  return { api, default: api, BASE_URL: '' };
});
vi.mock('@azure/msal-react', () => ({ useMsal: () => ({ instance: {}, accounts: [{ name: 'Test Person', username: 'person@example.test' }] }) }));
vi.mock('../contexts/RoleContext.jsx', () => ({ ROLES: { owner: { level: 5 } }, MODULES: [], MODULE_LEVELS: {}, grantLevel: (x) => x,
  useRole: () => ({ myRole: 'owner', myLevel: 5, can: () => true, myGrantedModules: new Map([['property-asset', 'full']]) }) }));
vi.mock('../views/InventoryManagement.jsx', () => ({ AddItemModal: () => null }));
vi.mock('./components/portfolio/PortfolioMap.jsx', () => ({ PortfolioMap: () => null, default: () => null }));

const lot = (id, name, more = {}) => ({ id, name, kind: 'property', devStage: 'Entitlement', address: `${name} St`, _rev: '1', ...more });
const WS = () => ({
  properties: [
    lot('a', 'Alpha Lot', { apn: 'apn-A', zoning: 'R1', siteName: 'Group', primary: true, parcelOrder: 0, cubbyFacilityId: 'F', workSiteIds: ['S'], ledgerLocation: '66000-1' }),
    lot('b', 'Beta Lot', { apn: 'apn-B', zoning: 'R2', siteName: 'Group', parentId: 'a', parcelOrder: 1,
      permits: [{ 'Permit No': 'P-1', 'Permit Status': 'Open' }, { 'Permit No': 'P-2', 'Permit Status': 'Open' }, { 'Permit No': 'P-3', 'Permit Status': 'Open' }] }),
  ],
  warranties: [], inspections: [], documents: [], ahj: [], utilities: [], vendors: [], vservice: [], odometer: [], vdocs: [], maintenance: [], logs: [], _ts: 5,
});

let App, sync, editGuard;
const wait = (ms = 30) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const openAt = async (sub) => {
  render(<div className="nexus-asset-root"><App activeSub={sub} onSubChange={vi.fn()} /></div>);
  await wait(60);
};
/** A colleague's save reaches this tab, as the background pull brings it. */
const pull = async (change) => {
  const next = WS(); change(next); h.ws = { ...next, _ts: h.ws._ts + 10 };
  await act(async () => { window.dispatchEvent(new Event('focus')); await new Promise((r) => setTimeout(r, 60)); });
};
const sent = async () => { await wait(900); return h.saved.flatMap((b) => b.properties?.upsert || []); };
const parcels = () => screen.getByLabelText('Switch to parcel');

beforeEach(async () => {
  vi.resetModules(); localStorage.clear(); sessionStorage.clear();
  Element.prototype.scrollIntoView = () => {};
  h.saved = []; h.ws = WS(); h.reply = {};
  ({ default: App } = await import('./App.jsx'));
  sync = await import('./lib/sync.js');
  ({ editGuard } = await import('./lib/editGuard.js'));
});
afterEach(() => { act(() => { editGuard.cancelAll(); }); cleanup(); sync._resetQueue(); });

describe('Asset Management, one asset to the next', () => {
  it('asks before a parcel switch drops an edit, and never carries it over', async () => {
    await openAt('a:a:property');
    act(() => editGuard.startEdit());
    fireEvent.change(screen.getByLabelText('Zoning'), { target: { value: 'C9' } });
    fireEvent.change(parcels(), { target: { value: 'b' } });
    const ask = screen.getByRole('alertdialog');
    fireEvent.click(within(ask).getByText('Save Changes'));
    const rows = await sent();
    expect(rows.map((r) => [r.id, r.zoning])).toEqual([['a', 'C9']]);
    expect(editGuard.editing).toBe(false);
    act(() => editGuard.startEdit());
    expect(screen.getByLabelText('Zoning').value).toBe('R2');
  });

  it('an edit form left open without a change closes with its own asset', async () => {
    await openAt('a:a:property');
    act(() => editGuard.startEdit());
    fireEvent.change(parcels(), { target: { value: 'b' } });
    expect(screen.queryByRole('alertdialog')).toBe(null);
    expect(editGuard.editing).toBe(false);
  });

  it('a Details save leaves a field a colleague saved meanwhile', async () => {
    await openAt('a:a:property');
    act(() => editGuard.startEdit());
    await pull((ws) => { ws.properties[0].apn = 'apn-NEW'; ws.properties[0]._rev = '2'; });
    fireEvent.change(screen.getByLabelText('Zoning'), { target: { value: 'C9' } });
    act(() => editGuard.save());
    const [row] = await sent();
    expect([row.zoning, row.apn, row._rev]).toEqual(['C9', 'apn-NEW', '2']);
  });

  it('a duplicate leaves the facility, the work sites and the books location with the original', async () => {
    await openAt('a:a:property');
    fireEvent.click(screen.getByText('Manage Parcels'));
    fireEvent.click(screen.getByText(/Duplicate/));
    const copy = (await sent()).find((r) => !['a', 'b'].includes(r.id));
    expect(copy.name).toBe('Alpha Lot (Copy)');
    for (const k of ['cubbyFacilityId', 'workSiteIds', 'ledgerLocation', '_rev']) expect(copy).not.toHaveProperty(k);
  });
});

describe('a permit opened by position', () => {
  const editPermit = async (no) => { await openAt('a:b:permit'); fireEvent.click(screen.getAllByText(no)[0]); await wait(); return screen.getAllByRole('dialog').pop(); };

  it('is the same permit after a colleague removed one above it', async () => {
    const box = await editPermit('P-3');
    await pull((ws) => { ws.properties[1].permits.shift(); ws.properties[1]._rev = '2'; });
    fireEvent.change(within(box).getByDisplayValue('Open'), { target: { value: 'Issued' } });
    fireEvent.click(within(box).getByText('Save'));
    const [row] = await sent();
    expect(row.permits.map((p) => `${p['Permit No']} ${p['Permit Status']}`)).toEqual(['P-2 Open', 'P-3 Issued']);
  });

  it('is not saved over one that someone else changed, and the popup stays', async () => {
    const box = await editPermit('P-3');
    await pull((ws) => { ws.properties[1].permits[2]['Permit Status'] = 'Closed'; ws.properties[1]._rev = '2'; });
    fireEvent.change(within(box).getByDisplayValue('Open'), { target: { value: 'Issued' } });
    fireEvent.click(within(box).getByText('Save'));
    expect(await sent()).toEqual([]);
    expect(screen.getByText(/Someone else changed this row while you had it open/)).toBeTruthy();
    expect(within(box).getByDisplayValue('Issued')).toBeTruthy();
  });
});

it("says the server's own reason when it refuses a row, and what a restore came back without", async () => {
  await openAt('a:a:property');
  h.reply = { refused: [{ id: 'a', status: 409, message: 'Temecula is already connected to Beta Lot - disconnect it there first.' }],
    dropped: [{ id: 'b', message: 'Restored without what another property holds now: Temecula (Beta Lot).' }] };
  act(() => editGuard.startEdit());
  fireEvent.change(screen.getByLabelText('Zoning'), { target: { value: 'C9' } });
  act(() => editGuard.save());
  await wait(950);
  expect(screen.getByText(/Could not save - Temecula is already connected to Beta Lot - disconnect it there first\. Your last change/)).toBeTruthy();
  expect(screen.getByText(/^Restored without what another property holds now/)).toBeTruthy();
});
