import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { toCsv, csvName } from '../operations/csv';
import { combine, attentionItems, pastDueTrend, periodRange, periodStats, historyWindow, collectionSeries } from '../operations/model';

// Operations (storage facilities, Oct 2026): the screen reads Cubby through one
// endpoint. These are the render-smoke tests - every tab draws from the same
// payload without crashing, with one facility or several, and a failed read
// shows a message instead of a blank screen.

const getFacilityOps = vi.fn();
const facilityOpsLookup = vi.fn();
const facilityOpsReport = vi.fn();
const getOpsMarket = vi.fn();
const getOpsRates = vi.fn();
const recordOpsRate = vi.fn();
const getOpsNearby = vi.fn();
const addOpsCompetitor = vi.fn();
const checkOpsCompetitor = vi.fn();
const updateOpsCompetitor = vi.fn();
const getCubbySync = vi.fn();
const startCubbySync = vi.fn();
const opsRevenueTenants = vi.fn();
const getOpsCmaCompset = vi.fn();
const getOpsStoreHours = vi.fn();
const getOpsPricingReviewStatus = vi.fn();
const saveTaskTablePrefs = vi.fn(() => Promise.resolve({}));
vi.mock('../api', () => ({ api: {
  getOpsCmaCompset: (...a) => getOpsCmaCompset(...a),
  opsRevenueTenants: (...a) => opsRevenueTenants(...a),
  opsRevenueStrategies: () => Promise.resolve({ strategies: [] }),
  opsRevenueBatches: () => Promise.resolve({ batches: [] }),
  getOpsNearby: (...a) => getOpsNearby(...a), addOpsCompetitor: (...a) => addOpsCompetitor(...a),
  checkOpsCompetitor: (...a) => checkOpsCompetitor(...a), updateOpsCompetitor: (...a) => updateOpsCompetitor(...a),
  getFacilityOps: (...a) => getFacilityOps(...a), facilityOpsLookup: (...a) => facilityOpsLookup(...a),
  facilityOpsReport: (...a) => facilityOpsReport(...a), getOpsMarket: (...a) => getOpsMarket(...a),
  recordOpsRate: (...a) => recordOpsRate(...a), getOpsRates: (...a) => getOpsRates(...a),
  getCubbySync: (...a) => getCubbySync(...a), startCubbySync: (...a) => startCubbySync(...a),
  // Reports > Reports (Oct 20) loads its list on open; the export test below uses Quick Exports.
  opsReportCatalog: () => Promise.resolve({ categories: [], reports: [] }),
  getOpsSiteMapFacilities: () => Promise.resolve([{ facilityId: 'fac_b', modelId: 'm', name: 'Murrieta' }]),
  getOpsStoreHours: (...a) => getOpsStoreHours(...a),
  // Pricing Review (11/29/2026) is in the bar only when this says its switch is on.
  getOpsPricingReviewStatus: (...a) => getOpsPricingReviewStatus(...a),
  // The person's columns, kept in their profile (operations/opsPrefs.js).
  getTaskTablePrefs: () => Promise.resolve({ prefs: {} }), saveTaskTablePrefs: (...a) => saveTaskTablePrefs(...a),
} }));
// The Site Map tab loads three.js; a stand-in says which facility it was handed,
// and reports its own search box on screen unless `siteMapReady` is false (still
// loading, failed, or no site model).
let siteMapReady = true;
vi.mock('../operations/SiteMap', async () => {
  const { useEffect } = await import('react');
  return { default: function SiteMapStub({ facility, onMapSearch }) {
    const ready = !!facility && siteMapReady;
    useEffect(() => { onMapSearch?.(ready); }, [ready, onMapSearch]);
    return <div>Site Map for {facility?.shortName || 'none'}</div>;
  } };
});
// Pricing Review loads its own data; a stand-in says which facility it was handed.
vi.mock('../operations/PricingReview', () => ({
  default: function PricingReviewStub({ facility }) { return <div>Pricing Review for {facility?.shortName || 'none'}</div>; },
}));
let isManager = false;
vi.mock('../contexts/RoleContext', () => ({ useRole: () => ({ can: (r) => (r === 'manager' ? isManager : true) }) }));
const downloadCsv = vi.fn();
vi.mock('../operations/csv', async (orig) => ({ ...(await orig()), downloadCsv: (...a) => downloadCsv(...a) }));
vi.mock('../components/ModuleTabs', () => ({
  default: ({ tabs, active, onChange }) => (
    <div role="tablist">{tabs.map((t) => <button key={t.key} role="tab" aria-selected={t.key === active} data-items={(t.items || []).map((i) => i.label).join('|')} onClick={() => onChange(t.key)}>{t.label}</button>)}</div>
  ),
  ModuleActions: ({ children }) => children,
}));

const FacilityOperations = (await import('./FacilityOperations')).default;
const { __setTablePrefsCache } = await import('../tasks/tableCols');
const { dialog: nxDialog } = await import('../ui/dialog');

// Rate Management is Miranda's CMA (Oct 21 2026): four Pricing menu items
// (market, market-comps, market-history, market-review). Its facility is the
// page's one Facility dropdown (opening on the first facility). The website
// reader and the nearby list (the Market screen) open from Comp Set & Manual
// Entry > Website Reading & Nearby.
const RATES_VIEW = { facilityId: 'fac_a', facility: 'Temecula', name: 'Greens Storage Temecula', asOf: '2026-10-13', address: '', billingCycle: 'MONTHLY',
  lastSurvey: '', cubbyGroups: { ok: true, count: 0, error: '' }, compSet: { active: 0, web: 0, stortrack: 0, manual: 0, closed: 0 },
  kpis: { vsMarket: null, rateable: 0, belowMarket: 0, occupancy: 0, units: 0, rented: 0, offline: 0, ready: 0, readyDelta: 0 },
  attention: [], rows: [], competitors: [], freshDays: 120, minCompetitors: 2, pushes: [], canEdit: true, canMark: true };
// The Facility picker is a button opening a listbox (Oct 21: so All Facilities
// and the TPM heading line up). These open it, read it and pick from it.
const NAMES = { fac_a: 'Temecula', fac_b: 'Murrieta' };
const facilityBtn = () => screen.getByLabelText('Facility');
const facilityValue = () => facilityBtn().dataset.value;
async function pickFacility(idOrName) {
  fireEvent.click(await screen.findByLabelText('Facility'));
  fireEvent.click(within(screen.getByRole('listbox', { name: 'Facilities' })).getByRole('option', { name: NAMES[idOrName] || idOrName }));
}
function facilityOptions() {
  fireEvent.click(facilityBtn());
  const list = screen.getByRole('listbox', { name: 'Facilities' });
  const names = within(list).getAllByRole('option').map((o) => o.textContent);
  fireEvent.keyDown(list, { key: 'Escape' });
  return names;
}
const COMPSET = { facilityId: 'fac_a', facility: 'Temecula', name: 'Greens Storage Temecula', asOf: '2026-10-13', lockDays: 30,
  methods: { phone: 'Phone Call' }, storageAccess: [], parkingAccess: [], unitTypes: [], competitors: [],
  counts: { active: 0, website: 0, manual: 0, closed: 0 } };
async function openCompSet(id = 'fac_a') {
  getOpsCmaCompset.mockResolvedValue({ ...COMPSET, facilityId: id });
  await pickFacility(id);
  fireEvent.click(await screen.findByRole('button', { name: /Website Reading & Nearby/ }));
}
const { default: SyncStatus } = await import('../operations/SyncStatus');
const { syncDelayed } = await import('../operations/sync');

function facility(id, shortName, over = {}) {
  return {
    id, name: `Greens Storage ${shortName}`, shortName, asOf: '2026-10-13',
    units: { total: 100, rented: 70, vacant: 20, unavailable: 10 },
    area: { total: 20000, rented: 14000 },
    rent: { rentRoll: 1400000, streetRented: 1500000, vacantPotential: 400000, belowStreetGap: 100000, belowStreetCount: 12 },
    autoPay: 50, protected: 30,
    pastDue: {
      total: 90000, tenants: 2,
      buckets: { d0_30: 30000, d30_60: 60000, d60_90: 0, d90_120: 0, d120_plus: 0, unknown: 0 },
      rows: [{ unit: 'A12', tenant: 'Pat Example', amount: 60000, oldest: 'd30_60', buckets: {}, autoPay: false, overlocked: false, paidThrough: '2026-08-31', url: 'https://app.cubbystorage.com/tenants/cust_1' }],
    },
    locks: { toPlace: [{ unit: 'A12', tenant: 'Pat Example', paidThrough: '2026-08-31', url: '' }], toRemove: [], applied: 1 },
    history: [{ month: '2026-09', moveIns: 4, moveOuts: 2, rented: 68 }, { month: '2026-10', moveIns: 3, moveOuts: 1, rented: 70 }],
    moves: { insMtd: 3, outsMtd: 1, movingOut: [{ unit: 'B02', tenant: 'Sam Example', date: '2026-10-20', url: '' }], movingIn: [],
      daily: [{ date: '2026-09-20', ins: 4, outs: 2 }, { date: '2026-10-02', ins: 3, outs: 1 }] },
    rentChanges: { count: 0, lift: 0 },
    unitTypes: [{ name: "10' x 20' Drive-Up", total: 100, rented: 70, vacant: 20, unavailable: 10, street: 20000, rentSum: 1400000, vacantPotential: 400000 }],
    belowStreet: [{ unit: 'C03', tenant: 'Lee Example', type: "10' x 20' Drive-Up", rent: 15000, street: 20000, moveIn: '2024-02-01', lastChange: '', url: '' }],
    offMarket: [{ unit: 'D09', type: "10' x 20' Drive-Up", reason: 'REPAIRS_REQUIRED', note: 'Door off track', street: 20000 }],
    leads: { total: 10, open: 1, reserved: 0, converted: 4, byStatus: {}, rows: [{ status: 'NEW', source: 'Website', createdAt: '', ageDays: 3, targetMoveIn: '2026-10-25', url: '' }] },
    tasks: { open: 1, overdue: 1, rows: [{ title: 'Sweep aisle B', dueDate: '2026-10-10', overdue: true, unit: '' }] },
    payments: { collectedMtd: 900000, daily: [{ date: '2026-09-20', collected: 500000, failed: 2 }, { date: '2026-10-12', collected: 300000, failed: 1 }], failed: [{ date: '2026-10-12', amount: 20000, method: 'CREDIT_CARD', reason: 'Insufficient funds', tenant: 'Pat Example', unit: 'A12', url: '' }] },
    ...over,
  };
}

const PAYLOAD = {
  organization: 'Greens Storage', fetchedAt: '2026-10-13T16:00:00Z', trend: [],
  syncedAt: new Date().toISOString(), syncStatus: 'ok', syncRunning: false, cubbyConfigured: true,
  facilities: [facility('fac_a', 'Temecula'), facility('fac_b', 'Murrieta', { units: { total: 50, rented: 45, vacant: 5, unavailable: 0 } })],
};

const NO_NEARBY = { facilityId: 'fac_a', radiusKm: 8, radiusMiles: 5, attribution: 'Nearby facilities from OpenStreetMap contributors', facilities: [], detail: '' };

beforeEach(() => {
  __setTablePrefsCache({});
  saveTaskTablePrefs.mockClear();
  getFacilityOps.mockReset().mockResolvedValue(PAYLOAD);
  getOpsNearby.mockReset().mockResolvedValue(NO_NEARBY);
  getOpsRates.mockReset().mockResolvedValue(RATES_VIEW);
  getOpsCmaCompset.mockReset().mockResolvedValue(COMPSET);
  getOpsStoreHours.mockReset().mockResolvedValue(null);
  getOpsPricingReviewStatus.mockReset().mockResolvedValue({ reviewScreen: false });
  opsRevenueTenants.mockReset().mockResolvedValue({ facilityId: 'fac_a', facility: 'Temecula', asOf: '2026-10-13', unitTypes: [], defaults: {}, tenants: [] });
  localStorage.removeItem('nexus.ops.facility');   // the remembered facility
  localStorage.removeItem('nexus.ops.facility.open');
});

describe('Operations module', () => {
  it('draws every tab from one read', async () => {
    const { rerender } = render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    expect(await screen.findByText('Facility Scorecard')).toBeTruthy();
    expect(screen.getByRole('button', { name: /^82\.1% full\./ })).toBeTruthy();   // 115 rented of 140 rentable storage units
    rerender(<FacilityOperations activeSub="collections" onSubChange={() => {}} />);
    expect(screen.getByText('Tenants Past Due', { selector: '.ops-sec-title' })).toBeTruthy();
    rerender(<FacilityOperations activeSub="units" onSubChange={() => {}} />);
    expect(screen.getByText('Off-Market Units')).toBeTruthy();
    rerender(<FacilityOperations activeSub="worklist" onSubChange={() => {}} />);
    expect(screen.getAllByText('Sweep aisle B').length).toBe(2);          // one per facility
    expect(getFacilityOps).toHaveBeenCalledTimes(1);
  });

  // Neil, 11/21/2026: hours clocked at each store sit on the scorecard - hours:minutes, a dash
  // for a store no work site covers, and no column at all when there is nothing to show.
  it('shows the hours clocked at each store on the Facility Scorecard', async () => {
    getOpsStoreHours.mockResolvedValue({ from: '2026-11-14', to: '2026-11-20', days: 7,
      stores: { fac_a: { minutes: 7710, people: 4, sites: ['Temecula Gate'] } } });
    render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    await screen.findByText('Facility Scorecard');
    expect(await screen.findByRole('columnheader', { name: 'Hours, 7 Days' })).toBeTruthy();
    expect(screen.getByTitle('128:30 clocked by 4 people at Temecula Gate, 11/14/2026 - 11/20/2026').textContent).toBe('128:30');
    expect(screen.getByTitle('No Time Clock work site covers this store.').textContent).toBe('-');
  });

  it('leaves the hours column off when the read fails or has no store', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getOpsStoreHours.mockRejectedValue(new Error('down'));
    render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    await screen.findByText('Facility Scorecard');
    await waitFor(() => expect(getOpsStoreHours).toHaveBeenCalled());
    expect(screen.queryByRole('columnheader', { name: /^Hours,/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^82\.1% full\./ })).toBeTruthy();          // the rest of the screen is untouched
  });

  // Oct 21 (Visesh): the bar is five dropdowns like Accounting's - every screen
  // and every view inside one is a menu item, never a View box in the page.
  it('draws the bar as four menus, and a menu item opens its screen and view', async () => {
    const onSubChange = vi.fn();
    isManager = true;   // ECRI Management is for managers
    const { rerender } = render(<FacilityOperations activeSub="overview" onSubChange={onSubChange} />);
    await screen.findByText('Facility Scorecard');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Dashboard', 'Facilities', 'Revenue Management', 'Reports']);
    isManager = false;
    // The view comes from the bar: no View box in the page.
    rerender(<FacilityOperations activeSub="reports-exports" onSubChange={onSubChange} />);
    expect(await screen.findByRole('button', { name: 'Export Tenants Past Due' })).toBeTruthy();
    expect(screen.queryByLabelText('View')).toBeNull();
    // A menu's own key opens its first item.
    rerender(<FacilityOperations activeSub="facilities" onSubChange={onSubChange} />);
    expect(screen.getByText('Tenants Past Due', { selector: '.ops-sec-title' })).toBeTruthy();
  });

  // Pricing Review (Neil, 11/29/2026): built, not activated. It is in the bar
  // only while its server switch is on, last in Revenue Management so no
  // existing key lands anywhere new.
  const revenueItems = () => screen.getByRole('tab', { name: 'Revenue Management' }).dataset.items.split('|');

  it('keeps Pricing Review out of the bar while its switch is off, and a link to it lands on Overview', async () => {
    isManager = true;
    render(<FacilityOperations activeSub="rate-review" onSubChange={vi.fn()} />);
    await screen.findByText('Facility Scorecard');
    await waitFor(() => expect(getOpsPricingReviewStatus).toHaveBeenCalledTimes(1));
    expect(revenueItems()).toEqual(['Rate Management', 'ECRI Management']);
    expect(screen.queryByText(/Pricing Review for/)).toBeNull();
    isManager = false;
  });

  it('keeps Pricing Review out of the bar when the switch cannot be read', async () => {
    getOpsPricingReviewStatus.mockRejectedValue(new Error('down'));
    render(<FacilityOperations activeSub="rate-review" onSubChange={vi.fn()} />);
    await screen.findByText('Facility Scorecard');
    expect(revenueItems()).toEqual(['Rate Management', 'ECRI Management']);   // below a manager it holds ECRI alone
    expect(screen.queryByText(/Pricing Review for/)).toBeNull();
  });

  it('shows Pricing Review last in Revenue Management once its switch is on, for one facility', async () => {
    getOpsPricingReviewStatus.mockResolvedValue({ reviewScreen: true });
    isManager = true;
    const { rerender } = render(<FacilityOperations activeSub="rate-review" onSubChange={vi.fn()} />);
    expect(await screen.findByText('Pricing Review for Temecula')).toBeTruthy();
    expect(revenueItems()).toEqual(['Rate Management', 'ECRI Management', 'Pricing Review']);
    // The menu's own key still opens what it always did.
    rerender(<FacilityOperations activeSub="revenue-management" onSubChange={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Pricing Review for/)).toBeNull());
    isManager = false;
  });

  it('narrows to one facility, and an old bookmarked tab lands on Overview', async () => {
    render(<FacilityOperations activeSub="reputation" onSubChange={() => {}} />);
    expect(await screen.findByText('Facility Scorecard')).toBeTruthy();   // the Overview
  });

  // Oct 28 2026 call with Neil (B1): the Dashboard has its own filter bar -
  // any set of properties and a preset or custom period - instead of the State
  // and Facility dropdowns, kept in the person's profile.
  it('filters the Dashboard by any set of properties, kept for the person', async () => {
    render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    await screen.findByText('Facility Scorecard');
    expect(screen.queryByLabelText('Facility')).toBeNull();               // not the one-facility dropdown here
    fireEvent.click(screen.getByRole('button', { name: /All Properties/ }));
    fireEvent.click(screen.getByLabelText(/Temecula/));                   // all but Temecula
    expect(await screen.findByRole('button', { name: /^90\.0% full\./ })).toBeTruthy();   // Murrieta alone: 45 of 50
    expect(screen.queryByText('Facility Scorecard')).toBeNull();
    await waitFor(() => expect(saveTaskTablePrefs).toHaveBeenCalledWith('ops-dash', expect.objectContaining({
      data: expect.objectContaining({ ids: ['fac_b'] }) })));
  });

  it('takes a custom date range on the Dashboard', async () => {
    render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    await screen.findByText('Facility Scorecard');
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'custom' } });
    await waitFor(() => expect(saveTaskTablePrefs).toHaveBeenCalledWith('ops-dash', expect.objectContaining({
      data: expect.objectContaining({ period: 'custom', from: expect.stringMatching(/^\d{4}-/), to: expect.stringMatching(/^\d{4}-/) }) })));
  });

  // B2: the person adds, removes and rearranges the Dashboard's cards.
  it('lets each person customize the Dashboard cards', async () => {
    render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    await screen.findByText('Facility Scorecard');
    const order = () => [...document.querySelectorAll('[data-card]')].map((n) => n.dataset.card);
    const DEFAULT = ['kpis', 'attention', 'scorecard', 'rented-trend', 'moves-trend', 'past-due-trend', 'collected'];   // no TPM store here, so no TPM card
    expect(order()).toEqual(DEFAULT);
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const panel = screen.getByRole('dialog', { name: 'Customize the Dashboard' });
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove Needs Attention' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Move Facility Scorecard down' }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Add Past Due by Age' }));
    expect(order()).toEqual(['kpis', 'rented-trend', 'scorecard', 'moves-trend', 'past-due-trend', 'collected', 'aging']);
    expect(document.querySelector('[data-card="attention"]')).toBeNull();
    expect(within(document.querySelector('[data-card="aging"]')).getByText('Past Due by Age')).toBeTruthy();
    await waitFor(() => expect(saveTaskTablePrefs).toHaveBeenCalledWith('ops-dash', expect.objectContaining({
      data: expect.objectContaining({ cards: ['kpis', 'rented-trend', 'scorecard', 'moves-trend', 'past-due-trend', 'collected', 'tpm', 'aging'] }) })));
    fireEvent.click(within(panel).getByRole('button', { name: /Reset to Default/ }));
    expect(order()).toEqual(DEFAULT);
  });

  // Neil, 12/27/2026: one choice of properties and period for every tab. A
  // figure and the list it opens always cover the same places and days.
  it('covers the same properties and period on every tab', async () => {
    __setTablePrefsCache({ 'ops-dash': { data: { ids: ['fac_b'], period: 'last-month' } } });
    const { rerender } = render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    expect(await screen.findByRole('button', { name: /^90\.0% full\./ })).toBeTruthy();   // Murrieta alone
    for (const tab of ['collections', 'units', 'worklist', 'reports']) {
      rerender(<FacilityOperations activeSub={tab} onSubChange={() => {}} />);
      expect(screen.getByRole('button', { name: 'Murrieta' })).toBeTruthy();   // the picker reads the one property
      expect(screen.getByLabelText('Period').value).toBe('last-month');
      expect(screen.queryByLabelText('State')).toBeNull();
    }
    // A one-at-a-time tab follows the one property picked.
    rerender(<FacilityOperations activeSub="market" onSubChange={() => {}} />);
    expect(facilityValue()).toBe('fac_b');
  });

  it('opens on the facility another module handed over, once', async () => {
    const { openFacility } = await import('../operations/facilityChoice');
    openFacility('fac_b', 'units');
    render(<FacilityOperations activeSub="units" onSubChange={() => {}} />);
    expect(await screen.findByRole('button', { name: 'Murrieta' })).toBeTruthy();
    // Handed over while Operations is already open (a bell): it moves too.
    openFacility('fac_a', 'units');
    expect(await screen.findByRole('button', { name: 'Temecula' })).toBeTruthy();
    expect(localStorage.getItem('nexus.ops.facility.open')).toBeNull();   // read once: a later visit keeps the person's own pick
  });

  it('keeps the facility across the one-at-a-time tabs, and no tab shows a second facility picker', async () => {
    isManager = true;   // ECRI Management is for managers
    try {
      const { rerender } = render(<FacilityOperations activeSub="market" onSubChange={() => {}} />);
      await screen.findByLabelText('Facility');
      await pickFacility('fac_b');
      const one = async () => {
        await waitFor(() => expect(screen.getAllByLabelText('Facility')).toHaveLength(1));
        expect(facilityValue()).toBe('fac_b');
        // No select lists the facilities: the one picker is the listbox.
        expect([...document.querySelectorAll('select')].filter((s) => [...s.options].some((o) => o.textContent === 'Temecula'))).toHaveLength(0);
        expect(screen.queryByRole('button', { name: 'Temecula' })).toBeNull();
      };
      await one();
      await waitFor(() => expect(getOpsRates).toHaveBeenLastCalledWith('fac_b'));
      rerender(<FacilityOperations activeSub="revenue" onSubChange={() => {}} />);
      await one();
      await waitFor(() => expect(opsRevenueTenants).toHaveBeenLastCalledWith('fac_b'));
      // Every property is still picked for the rest; back on Rate Management it is still Murrieta.
      rerender(<FacilityOperations activeSub="units" onSubChange={() => {}} />);
      expect(screen.queryByLabelText('Facility')).toBeNull();
      expect(screen.getByRole('button', { name: 'All Properties (2)' })).toBeTruthy();
      rerender(<FacilityOperations activeSub="market" onSubChange={() => {}} />);
      expect(facilityValue()).toBe('fac_b');
    } finally {
      isManager = false;
    }
  });

  // Miranda (Oct 21): Cubby calls it Facility Tasks, and Revenue Management is ECRI Management.
  it("uses Cubby's names in the menus: Facility Tasks and ECRI Management", async () => {
    isManager = true;
    try {
      render(<FacilityOperations activeSub="worklist" onSubChange={() => {}} />);
      expect((await screen.findAllByText('Sweep aisle B')).length).toBe(2);   // the worklist key still opens it
      const tabs = screen.getAllByRole('tab');
      expect(tabs.find((t) => t.textContent === 'Facilities').dataset.items.split('|')).toContain('Facility Tasks');
      expect(tabs.map((t) => t.dataset.items).join('|')).not.toMatch(/Worklist/);
      // Revenue Management holds both sections (Oct 28 2026 call, B15).
      expect(tabs.find((t) => t.textContent === 'Revenue Management').dataset.items.split('|')).toEqual(['Rate Management', 'ECRI Management']);
    } finally {
      isManager = false;
    }
  });

  it('works the facility list from the keyboard', async () => {
    render(<FacilityOperations activeSub="market" onSubChange={() => {}} />);
    await screen.findByLabelText('Facility');
    fireEvent.keyDown(facilityBtn(), { key: 'ArrowDown' });
    const list = screen.getByRole('listbox', { name: 'Facilities' });
    const [temecula, murrieta] = within(list).getAllByRole('option');
    expect(temecula).toHaveClass('ops-fp-in');               // every facility one indent in
    expect(murrieta).toHaveClass('ops-fp-in');
    expect(list).toHaveAttribute('aria-activedescendant', temecula.id);
    fireEvent.keyDown(list, { key: 'End' });
    expect(list).toHaveAttribute('aria-activedescendant', murrieta.id);
    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(list).toHaveAttribute('aria-activedescendant', temecula.id);
    fireEvent.keyDown(list, { key: 'm' });                    // type-ahead
    expect(list).toHaveAttribute('aria-activedescendant', murrieta.id);
    fireEvent.keyDown(list, { key: 'Enter' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(facilityValue()).toBe('fac_b');
  });

  // Neil (Oct 21): CA vs TX - a whole state is one pick in the property picker, on every tab.
  it('picks a whole state in one click', async () => {
    getFacilityOps.mockResolvedValue({ ...PAYLOAD, facilities: [{ ...PAYLOAD.facilities[0], state: 'CA' }, { ...PAYLOAD.facilities[1], state: 'TX' }] });
    render(<FacilityOperations activeSub="units" onSubChange={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'All Properties (2)' }));
    fireEvent.change(screen.getByLabelText('Quick Pick'), { target: { value: 'State: TX' } });
    expect(await screen.findByRole('button', { name: 'Murrieta' })).toBeTruthy();
  });

  it('opens a one-facility tab on the first facility when every property is picked, and keeps them all for the rest', async () => {
    const { rerender } = render(<FacilityOperations activeSub="market" onSubChange={() => {}} />);
    await screen.findByLabelText('Facility');
    expect(facilityValue()).toBe('fac_a');
    expect(facilityOptions()).toEqual(['Temecula', 'Murrieta']);   // no All on this tab
    await waitFor(() => expect(getOpsRates).toHaveBeenCalledWith('fac_a'));
    rerender(<FacilityOperations activeSub="units" onSubChange={() => {}} />);
    expect(screen.getByRole('button', { name: 'All Properties (2)' })).toBeTruthy();
  });

  it('opens the Site Map on the first facility that has a site model', async () => {
    render(<FacilityOperations activeSub="site-map" onSubChange={() => {}} />);
    expect(await screen.findByText('Site Map for Murrieta')).toBeTruthy();   // Temecula has no model
    expect(facilityValue()).toBe('fac_b');
    // one search on this tab: the map's own (it finds tenants too), not a second box above it
    await waitFor(() => expect(screen.queryByLabelText('Find a unit or tenant across every facility')).toBeNull());
  });

  it('keeps the page search on the Site Map tab while the map is not on screen', async () => {
    siteMapReady = false;
    try {
      render(<FacilityOperations activeSub="site-map" onSubChange={() => {}} />);
      expect(await screen.findByText('Site Map for Murrieta')).toBeTruthy();
      expect(screen.getByLabelText('Find a unit or tenant across every facility')).toBeTruthy();
    } finally {
      siteMapReady = true;
    }
  });

  it('jumps from a flagged item to its tab and facility', async () => {
    const onSubChange = vi.fn();
    render(<FacilityOperations activeSub="overview" onSubChange={onSubChange} />);
    fireEvent.click((await screen.findAllByText('1 unit needs an overlock'))[0]);
    expect(onSubChange).toHaveBeenCalledWith('worklist');
  });

  it('opens the list behind a KPI, on another tab when that is where it lives', async () => {
    const onSubChange = vi.fn();
    render(<FacilityOperations activeSub="overview" onSubChange={onSubChange} />);
    fireEvent.click(await screen.findByRole('button', { name: /past due\. Show tenants past due$/ }));
    expect(onSubChange).toHaveBeenCalledWith('collections');
  });

  it('narrows the past-due table from a KPI, and clears it again', async () => {
    render(<FacilityOperations activeSub="collections" onSubChange={() => {}} />);
    const table = () => document.getElementById('ops-past-due');
    await screen.findByText('Tenants Past Due', { selector: '.ops-sec-title' });
    expect(table().querySelectorAll('tbody tr')).toHaveLength(2);          // one per facility
    fireEvent.click(screen.getByRole('button', { name: /is older than 30 days\./ }));
    expect(screen.getByRole('button', { name: 'Filters, 1 set' })).toBeTruthy();   // the page's own Filters, not a second narrowing
    fireEvent.click(screen.getByRole('button', { name: 'Clear Filters' }));
    expect(screen.getByRole('button', { name: 'Filters' })).toBeTruthy();
    expect(table().querySelectorAll('tbody tr')).toHaveLength(2);
  });

  it('saves what the bar says as a view and puts it back in one click, on its own page', async () => {
    const onSubChange = vi.fn();
    const ask = vi.spyOn(nxDialog, 'prompt').mockResolvedValue('  Old Balances ');
    const { rerender } = render(<FacilityOperations activeSub="collections" onSubChange={onSubChange} />);
    fireEvent.click(await screen.findByRole('button', { name: /is older than 30 days\./ }));
    fireEvent.click(screen.getByRole('button', { name: 'Views' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save This View...' }));
    await waitFor(() => expect(ask).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Clear Filters' }));
    rerender(<FacilityOperations activeSub="units" onSubChange={onSubChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Views' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Old Balances\s*Collections$/ }));
    expect(onSubChange).toHaveBeenLastCalledWith('collections');
    rerender(<FacilityOperations activeSub="collections" onSubChange={onSubChange} />);
    expect(screen.getByRole('button', { name: 'Filters, 1 set' })).toBeTruthy();
    ask.mockRestore();
  });

  it('opens a list from another page with just what the figure counted, never an older filter', async () => {
    const onSubChange = vi.fn();
    const { rerender } = render(<FacilityOperations activeSub="collections" onSubChange={onSubChange} />);
    fireEvent.click(await screen.findByRole('button', { name: /is older than 30 days\./ }));
    rerender(<FacilityOperations activeSub="overview" onSubChange={onSubChange} />);
    fireEvent.click(await screen.findByRole('button', { name: /past due\. Show tenants past due$/ }));
    rerender(<FacilityOperations activeSub="collections" onSubChange={onSubChange} />);
    expect(screen.getByRole('button', { name: 'Filters' })).toBeTruthy();
  });

  it('opens every old Rate Management page as a view of one of the five', async () => {
    const onSubChange = vi.fn();
    const at = { 'market-cma': 'CMA', 'pricing-competitive': 'Competitive Pricing', 'market-comps': 'Comp Set & Manual Entry', market: 'CMA Overview',
      'pricing-standard': 'Standard Rates', 'market-history': 'Rate History', 'pricing-trends': 'Trends', pricing: 'Pricing Insights',
      'pricing-risk': 'Revenue at Risk', 'pricing-discounts': 'Discounts' };
    const { rerender } = render(<FacilityOperations activeSub="market" onSubChange={onSubChange} />);
    for (const [key, name] of Object.entries(at)) {
      rerender(<FacilityOperations activeSub={key} onSubChange={onSubChange} />);
      const views = await screen.findByRole('group', { name: 'Show' });
      expect(within(views).getByRole('button', { pressed: true }).textContent).toBe(name);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Revenue at Risk' }));
    expect(onSubChange).toHaveBeenLastCalledWith('pricing-risk');
  });

  it('makes a tenant name the way into Cubby', async () => {
    render(<FacilityOperations activeSub="collections" onSubChange={() => {}} />);
    const links = await screen.findAllByRole('link', { name: 'Pat Example' });
    expect(links[0].getAttribute('href')).toBe('https://app.cubbystorage.com/tenants/cust_1');
  });

  it('re-counts activity when the period changes, and leaves balances alone', async () => {
    render(<FacilityOperations activeSub="collections" onSubChange={() => {}} />);
    await screen.findByText('Tenants Past Due', { selector: '.ops-sec-title' });
    const said = () => document.querySelector('.ops-say').textContent;
    expect(said()).toContain('$6,000 collected this month');   // $3,000 at each of two facilities
    expect(said()).toContain('2 failed payments');
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'last-month' } });
    expect(said()).toContain('$10K collected last month');
    expect(said()).toContain('4 failed payments');
    expect(said()).toContain('$1,800 past due');               // a balance is as of today whatever the period
  });

  // Oct 23 (Charmi, item 17): a reload lands on the same screen with the same
  // period. It is kept in the person's profile, with the properties.
  it('keeps the period for the person, and ignores one that is no longer offered', async () => {
    const { unmount } = render(<FacilityOperations activeSub="collections" onSubChange={() => {}} />);
    await screen.findByText('Tenants Past Due', { selector: '.ops-sec-title' });
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: 'last-90' } });
    await waitFor(() => expect(saveTaskTablePrefs).toHaveBeenCalledWith('ops-dash', expect.objectContaining({ data: expect.objectContaining({ period: 'last-90' }) })));
    unmount();
    const again = render(<FacilityOperations activeSub="units" onSubChange={() => {}} />);
    expect((await screen.findByLabelText('Period')).value).toBe('last-90');
    again.unmount();
    __setTablePrefsCache({ 'ops-dash': { data: { period: 'last-decade' } } });
    render(<FacilityOperations activeSub="collections" onSubChange={() => {}} />);
    expect((await screen.findByLabelText('Period')).value).toBe('this-month');
  });

  it('pages a long list instead of growing the page, and finds a row by typing', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ unit: `D${String(i).padStart(2, '0')}`, type: 'Drive-Up', reason: 'OTHER', note: '', street: 20000 }));
    getFacilityOps.mockResolvedValue({ ...PAYLOAD, facilities: [facility('fac_a', 'Temecula', { offMarket: many })] });
    render(<FacilityOperations activeSub="units" onSubChange={() => {}} />);
    await screen.findByText('Off-Market Units');
    const card = () => document.getElementById('ops-off-market');
    expect(card().querySelectorAll('tbody tr')).toHaveLength(6);
    expect(card().textContent).toContain('1-6 of 30');
    fireEvent.click(screen.getByRole('button', { name: 'Next units' }));
    expect(card().textContent).toContain('7-12 of 30');
    expect(card().querySelectorAll('tbody tr')).toHaveLength(6);
    fireEvent.change(screen.getByLabelText('Search units'), { target: { value: 'd27' } });
    expect(card().querySelectorAll('tbody tr')).toHaveLength(1);
    expect(card().textContent).toContain('1-1 of 1 (30 in all)');
  });

  it('finds a unit from the lookup box', async () => {
    facilityOpsLookup.mockResolvedValue({ results: [{ facility: 'Temecula', facilityId: 'fac_a', unit: 'B211', type: "10' x 20'", status: 'rented',
      street: 20000, tenant: 'Pat Example', rent: 18000, balance: 14450, paidThrough: '2026-09-30', moveIn: '2025-01-15', autoPay: false, overlocked: true, url: 'https://app.cubbystorage.com/tenants/cust_1' }] });
    render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    await screen.findByText('Facility Scorecard');
    fireEvent.change(screen.getByLabelText('Find a unit or tenant across every facility'), { target: { value: 'b211' } });
    expect(await screen.findByText('$144.50')).toBeTruthy();
    expect(screen.getByText('09/30/2026')).toBeTruthy();
    expect(facilityOpsLookup).toHaveBeenCalledWith('b211');
  });

  it('exports a list from the screen and a report from Cubby', async () => {
    facilityOpsReport.mockResolvedValue({ title: 'Rent Roll', asOf: '2026-10-13', columns: ['Unit'], rows: [['A12']] });
    render(<FacilityOperations activeSub="reports-exports" onSubChange={() => {}} />);
    downloadCsv.mockClear();
    await screen.findByRole('button', { name: 'Export Tenants Past Due' });
    // The export rows remount when the screen re-renders, so a click can land on
    // a row that just left the page: click again until one lands, never twice.
    await waitFor(() => {
      if (!downloadCsv.mock.calls.length) {
        fireEvent.click(screen.getByRole('button', { name: 'Export Tenants Past Due' }));
        fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
      }
      expect(downloadCsv).toHaveBeenCalledTimes(1);
    });
    expect(downloadCsv.mock.calls[0][0]).toBe('Tenants Past Due - All Facilities - 10-13-2026.csv');
    expect(downloadCsv.mock.calls[0][2]).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Export Rent Roll' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /CSV/ }));
    await waitFor(() => expect(downloadCsv).toHaveBeenCalledTimes(2));
    expect(facilityOpsReport).toHaveBeenCalledWith('rent-roll', '');
    expect(downloadCsv.mock.calls[1].slice(1)).toEqual([['Unit'], [['A12']]]);
  });

  it('compares one facility against its market', async () => {
    const row = { name: "10' x 20' Drive-Up", width: 10, depth: 20, parking: false, total: 100, rented: 70, vacant: 30, street: 20000, averageRent: 19000,
      competitors: 2, marketLow: 21000, marketMedian: 22000, marketHigh: 23000, lowestBy: 'StorQuest', newestObservation: '2026-10-01',
      suggested: 20500, why: '70% occupied: some vacancy, so sit just under the market to fill it.', change: 500, monthlyImpact: 15000 };
    getOpsMarket.mockResolvedValue({ facilityId: 'fac_a', facility: 'Temecula', asOf: '2026-10-13', freshDays: 120, minCompetitors: 2, rows: [row],
      competitors: [{ id: 'c1', name: 'StorQuest', distanceMiles: 1.2, rates: [{ observedOn: '2026-10-01' }] }] });
    render(<FacilityOperations activeSub="market-comps" onSubChange={() => {}} />);
    await openCompSet();
    expect(await screen.findByText('9% Below')).toBeTruthy();                 // $200 against a $220 median
    expect(screen.getByText('$205')).toBeTruthy();
    expect(getOpsMarket).toHaveBeenCalledWith('fac_a');
    expect(screen.queryByLabelText('Period')).toBeNull();                     // a period does not apply here
  });

  it('shows rate moves, nearby facilities to add, and how each competitor was last read', async () => {
    const competitor = { id: 'c1', name: 'Example Storage', distanceMiles: 1.2, website: 'https://www.example.com', ratesUrl: 'https://www.example.com/units',
      watch: true, lastCheckedAt: '2026-10-13T16:05:00', lastStatus: 'ok', lastDetail: 'Read 6 rates',
      rates: [{ id: 'r1', width: 10, depth: 10, parking: false, rate: 14500, promo: '', observedOn: '2026-10-13', source: 'web' }] };
    const market = { facilityId: 'fac_a', facility: 'Temecula', asOf: '2026-10-13', freshDays: 120, minCompetitors: 2, rows: [],
      engine: { connected: true, everyHours: 24 }, competitors: [competitor],
      moves: [{ competitorId: 'c1', competitor: 'Example Storage', width: 10, depth: 10, parking: false, oldRate: 12900, newRate: 14500,
        percent: 12.4, date: '2026-10-13', promo: '', source: 'web' }] };
    const blocked = { ...competitor, id: 'c2', name: 'Sample Self Storage', lastStatus: 'blocked_by_robots', rates: [],
      lastDetail: "The site's robots rules do not allow automated readers on this page", lastCheckedAt: '2026-10-13T16:10:00' };
    getOpsMarket.mockResolvedValue(market);
    getOpsNearby.mockResolvedValue({ ...NO_NEARBY, facilities: [
      { osmId: 'way/2', name: 'Sample Self Storage', address: '100 Main St, Sampletown, CA 90000', website: 'https://sample.example.org', lat: 33.505, lng: -117.15, distanceMiles: 0.3 }] });
    addOpsCompetitor.mockResolvedValue({ ...market, competitors: [competitor, blocked] });
    checkOpsCompetitor.mockResolvedValue({ ...market, competitors: [{ ...competitor, lastDetail: 'Read 7 rates' }, blocked] });
    render(<FacilityOperations activeSub="market-comps" onSubChange={() => {}} />);
    await openCompSet();

    // The move: $129 to $145, up 12.4%, seen 10/13.
    const moves = (await screen.findByText('Rate Moves')).closest('.ops-sec');
    expect(moves.textContent).toContain('10% or more in the last 30 days');
    expect([...moves.querySelectorAll('tbody td')].map((td) => td.textContent))
      .toEqual(['Example Storage', '10 x 10', '$129', '$145', '+12.4%', '10/13/2026', 'Website']);
    expect(screen.getByText(/read once a day by an identified reader that follows the site's robots rules/)).toBeTruthy();

    // The competitor: where its rates are read from and how the last read went.
    const row = screen.getByRole('link', { name: 'www.example.com/units' }).closest('li');
    expect(row.textContent).toContain('Rates Read Read 6 rates. Checked 10/13/2026, 4:05 PM.');
    expect(row.textContent).toContain('Latest: 10 x 10 at $145 Website');
    expect(row.querySelector('input[type="checkbox"]').checked).toBe(true);

    // Nearby, with the OpenStreetMap credit, and Add sends what OpenStreetMap knew.
    expect(await screen.findByText('Nearby facilities from OpenStreetMap contributors')).toBeTruthy();
    expect(getOpsNearby).toHaveBeenCalledWith('fac_a');
    expect(screen.getByText('0.3 miles away - 100 Main St, Sampletown, CA 90000')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add Sample Self Storage' }));
    expect(addOpsCompetitor).toHaveBeenCalledWith({ facility_id: 'fac_a', name: 'Sample Self Storage', address: '100 Main St, Sampletown, CA 90000',
      website: 'https://sample.example.org', distance_miles: 0.3, lat: 33.505, lng: -117.15, osm_id: 'way/2' });
    expect(await screen.findByText('Blocked by Robots Rules')).toBeTruthy();
    expect(screen.getByText('No other storage facilities found within 5 miles.')).toBeTruthy();   // it left the nearby list

    fireEvent.click(screen.getAllByRole('button', { name: /Check Now/ })[0]);
    expect(await screen.findByText(/Read 7 rates\./)).toBeTruthy();
    expect(checkOpsCompetitor).toHaveBeenCalledWith('c1');
  });

  it('keeps the Market tab standing when the nearby list cannot be loaded', async () => {
    getOpsMarket.mockResolvedValue({ facilityId: 'fac_a', facility: 'Temecula', asOf: '2026-10-13', freshDays: 120, minCompetitors: 2, rows: [],
      competitors: [], moves: [], engine: { connected: false, everyHours: 24 } });
    getOpsNearby.mockRejectedValue(Object.assign(new Error('boom'), { status: 424 }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<FacilityOperations activeSub="market-comps" onSubChange={() => {}} />);
    await openCompSet();
    expect(await screen.findByText(/The nearby list could not be loaded just now/)).toBeTruthy();
    expect(screen.getByText('Our Rates Against the Market')).toBeTruthy();
    expect(screen.queryByText('Rate Moves')).toBeNull();
    expect(screen.getByText(/The automatic reader is not connected on this server yet/)).toBeTruthy();
  });

  it('shows a message, not a blank screen, when Cubby cannot be read', async () => {
    getFacilityOps.mockRejectedValue(Object.assign(new Error('boom'), { status: 424 }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    await waitFor(() => expect(screen.getByText("Couldn't load the facility figures from Cubby.")).toBeTruthy());
    expect(screen.queryByText('boom')).toBeNull();
  });
});

describe('Cubby sync indicator', () => {
  const NOW = Date.parse('2026-10-15T17:42:00Z');

  it('says when the figures were synced, with no warning while current', () => {
    render(<SyncStatus data={{ syncedAt: '2026-10-15T17:30:00Z', syncStatus: 'ok' }} now={NOW} />);
    expect(screen.getByTestId('ops-sync').textContent).toMatch(/^Synced \d{1,2}:\d{2} (AM|PM)$/);
    expect(screen.queryByText('Cubby Sync Delayed')).toBeNull();
  });

  it('warns when the last sync failed, only partly finished, or is over 45 minutes old', () => {
    expect(syncDelayed({ syncedAt: '2026-10-15T17:30:00Z', syncStatus: 'failed' }, NOW)).toBe(true);
    expect(syncDelayed({ syncedAt: '2026-10-15T17:30:00Z', syncStatus: 'partial' }, NOW)).toBe(true);
    expect(syncDelayed({ syncedAt: '2026-10-15T16:50:00Z', syncStatus: 'ok' }, NOW)).toBe(true);
    expect(syncDelayed({ syncedAt: '2026-10-15T17:00:00Z', syncStatus: 'ok' }, NOW)).toBe(false);
    expect(syncDelayed({ syncedAt: '', syncStatus: 'live' }, NOW)).toBe(false);
    render(<SyncStatus data={{ syncedAt: '2026-10-14T17:30:00Z', syncStatus: 'failed' }} now={NOW} />);
    expect(screen.getByText('Cubby Sync Delayed')).toBeTruthy();
    expect(screen.getByTestId('ops-sync').textContent).toMatch(/^Synced \d{2}\/\d{2}\/2026, /);   // another day shows the date
  });

  it('shows the indicator on the screen, and Refresh syncs then re-reads', async () => {
    getFacilityOps.mockResolvedValue({ ...PAYLOAD, syncedAt: '2026-10-15T08:00:00Z', syncStatus: 'partial' });
    startCubbySync.mockReset().mockResolvedValue({ started: true, runId: 'r1' });
    getCubbySync.mockReset().mockResolvedValue({ running: false, last: { status: 'ok' } });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
      expect(await screen.findByText('Cubby Sync Delayed')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
      expect(await screen.findByText(/Syncing from Cubby/)).toBeTruthy();
      await vi.advanceTimersByTimeAsync(3500);
      await waitFor(() => expect(getFacilityOps).toHaveBeenLastCalledWith(true));
      expect(startCubbySync).toHaveBeenCalledTimes(1);
      expect(getCubbySync).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a sync someone else started instead of failing', async () => {
    startCubbySync.mockReset().mockRejectedValue(Object.assign(new Error('A Cubby sync is already running.'), { status: 409 }));
    getCubbySync.mockReset().mockResolvedValue({ running: false, last: { status: 'ok' } });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
      await screen.findByText('Facility Scorecard');
      fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
      await vi.advanceTimersByTimeAsync(3500);
      await waitFor(() => expect(getFacilityOps).toHaveBeenLastCalledWith(true));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('No Cubby key on the server', () => {
  const KEY_HINT = /An administrator needs to set CUBBY_API_KEY/;

  it('says Cubby is not connected instead of a blank screen when nothing was ever synced', async () => {
    getFacilityOps.mockResolvedValue({ organization: '', fetchedAt: '', facilities: [], trend: [], syncedAt: '',
      syncStatus: 'not_configured', syncRunning: false, cubbyConfigured: false });
    // Below Manager: the plain sentence, no server setting's name (11/13/2026).
    const { unmount } = render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    expect(await screen.findByText('Cubby is not connected yet - ask IT to connect it.')).toBeTruthy();
    unmount();
    isManager = true;
    try {
      render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
      expect(await screen.findByText("Cubby is not connected on this server yet. An administrator needs to set CUBBY_API_KEY in the API's app settings.")).toBeTruthy();
    } finally {
      isManager = false;
    }
  });

  it('still shows the synced figures with the delayed chip, and the key hint to managers only', async () => {
    getFacilityOps.mockResolvedValue({ ...PAYLOAD, cubbyConfigured: false });
    isManager = false;
    const { unmount } = render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
    expect(await screen.findByText('Facility Scorecard')).toBeTruthy();
    expect(screen.getByText('Cubby Sync Delayed')).toBeTruthy();
    expect(screen.queryByText(KEY_HINT)).toBeNull();
    unmount();
    isManager = true;
    try {
      render(<FacilityOperations activeSub="overview" onSubChange={() => {}} />);
      expect(await screen.findByText(KEY_HINT)).toBeTruthy();
      expect(screen.getByText('Cubby Sync Delayed')).toBeTruthy();
    } finally {
      isManager = false;
    }
  });
});

describe('Operations figures', () => {
  it('adds facilities into one block and merges the monthly series', () => {
    const all = combine(PAYLOAD.facilities);
    expect(all.units).toEqual({ total: 150, rented: 115, vacant: 25, movingIn: 0, unavailable: 10 });
    expect(all.pastDue.total).toBe(180000);
    expect(all.history.map((h) => h.rented)).toEqual([136, 140]);
    expect(all.unitTypes).toHaveLength(1);
    expect(all.unitTypes[0].vacant).toBe(40);
    expect(combine([]).units.total).toBe(0);
  });

  it('flags a facility with many units off the market', () => {
    const items = attentionItems([facility('fac_c', 'Valley Center', { units: { total: 100, rented: 60, vacant: 10, unavailable: 30 } })]);
    expect(items.map((i) => [i.tab, i.text])).toContainEqual(['units', '30 of 100 storage units are off the market (30%)']);
    expect(items[0].tab).toBe('collections');                              // money owed leads the list
  });

  it('turns a period into dates counted from the facility day', () => {
    expect(periodRange('this-month', '2026-10-13')).toMatchObject({ from: '2026-10-01', to: '2026-10-13' });
    expect(periodRange('last-month', '2026-10-13')).toMatchObject({ from: '2026-09-01', to: '2026-09-30' });
    expect(periodRange('last-30', '2026-10-13')).toMatchObject({ from: '2026-09-14', to: '2026-10-13' });
    expect(periodRange('this-year', '2026-10-13')).toMatchObject({ from: '2026-01-01', to: '2026-10-13' });
    expect(periodRange('last-12', '2026-10-13')).toMatchObject({ from: '2025-10-14', to: '2026-10-13' });
  });

  it('counts only what happened inside the period', () => {
    const all = combine(PAYLOAD.facilities);
    expect(periodStats(all, periodRange('this-month', '2026-10-13'))).toMatchObject({ moveIns: 6, moveOuts: 2, collected: 600000, failed: 2 });
    expect(periodStats(all, periodRange('last-month', '2026-10-13'))).toMatchObject({ moveIns: 8, moveOuts: 4, collected: 1000000, failed: 4 });
  });

  it('never draws a trend of fewer than six months, and switches long periods to monthly bars', () => {
    const history = Array.from({ length: 36 }, (_, i) => ({ month: `${2023 + Math.floor((i + 10) / 12)}-${String(((i + 10) % 12) + 1).padStart(2, '0')}`, rented: i, moveIns: 0, moveOuts: 0 }));
    expect(history[35].month).toBe('2026-10');
    expect(historyWindow(history, periodRange('this-month', '2026-10-13'))).toHaveLength(6);
    expect(historyWindow(history, periodRange('last-12', '2026-10-13'))).toHaveLength(13);
    expect(historyWindow(history, periodRange('last-month', '2026-10-13')).at(-1).month).toBe('2026-09');
    const daily = Array.from({ length: 200 }, (_, i) => { const d = new Date(2026, 9, 13 - i); return { date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, collected: 100, failed: 0 }; }).reverse();
    expect(collectionSeries(daily, periodRange('last-30', '2026-10-13'))).toHaveLength(30);
    const yearly = collectionSeries(daily, periodRange('this-year', '2026-10-13'));
    expect(yearly.at(-1)).toMatchObject({ date: '2026-10', collected: 1300 });
  });

  it('writes a csv a spreadsheet opens safely', () => {
    expect(toCsv(['Unit', 'Tenant', 'Gap'], [['A1', 'Smith, Pat', '-20.00'], ['A2', '=HYPERLINK("x")', '5']]))
      .toBe('Unit,Tenant,Gap\r\nA1,"Smith, Pat",-20.00\r\nA2,"\'=HYPERLINK(""x"")",5');
    expect(csvName('Rent Roll', 'Temecula', '2026-10-13')).toBe('Rent Roll - Temecula - 10-13-2026.csv');
  });

  it('only draws a trend day once every chosen facility has a row for it', () => {
    const trend = [
      { date: '2026-10-12', facilityId: 'fac_a', pastDue: 100 }, { date: '2026-10-12', facilityId: 'fac_b', pastDue: 50 },
      { date: '2026-10-13', facilityId: 'fac_a', pastDue: 120 },
    ];
    expect(pastDueTrend(trend, ['fac_a', 'fac_b'])).toEqual([{ date: '2026-10-12', pastDue: 150, seen: 2 }]);
    expect(pastDueTrend(trend, ['fac_a'])).toHaveLength(2);
  });
});

// Customer Map (Neil, Oct 21 2026): managers and up only, like ECRI Management.
vi.mock('../operations/CustomerMap', () => ({ default: ({ facility }) => <div>Customer Map for {facility?.shortName || 'every facility'}</div> }));

describe('Customer Map menu item', () => {
  it('is in the Dashboard menu for managers and opens the map', async () => {
    isManager = true;
    try {
      render(<FacilityOperations activeSub="customer-map" onSubChange={() => {}} />);
      expect(await screen.findByText('Customer Map for every facility')).toBeTruthy();
      const dash = screen.getAllByRole('tab').find((t) => t.textContent === 'Dashboard');
      expect(dash.dataset.items.split('|')).toEqual(['Overview', 'Ops Budget', 'Portfolio', 'Site Map', 'Customer Map']);
    } finally {
      isManager = false;
    }
  });

  it('is hidden for everyone else, and its key opens the Overview', async () => {
    render(<FacilityOperations activeSub="customer-map" onSubChange={() => {}} />);
    await screen.findByText('Facility Scorecard');
    const dash = screen.getAllByRole('tab').find((t) => t.textContent === 'Dashboard');
    expect(dash.dataset.items).not.toMatch(/Customer Map/);
    expect(screen.queryByText(/Customer Map for/)).toBeNull();
  });
});
